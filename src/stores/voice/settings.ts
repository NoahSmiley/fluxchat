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

/** Set once voice gating has been turned off on this computer for the change of default (0.8.5). */
const GATING_OFF_ONCE_KEY = "flux-voice-gating-off-once";

/**
 * Voice gating is off by default from 0.8.5. Settings saved before then carry the old default
 * (on) whether or not anyone chose it, so it goes off once here; switched on again after that, it
 * stays on.
 */
function gatingOffOnce(settings: AudioSettings): AudioSettings {
  try {
    if (localStorage.getItem(GATING_OFF_ONCE_KEY)) return settings;
    localStorage.setItem(GATING_OFF_ONCE_KEY, "1");
  } catch {
    return settings;
  }
  if (!settings.voiceGating) return settings;
  const off = { ...settings, voiceGating: false };
  saveAudioSettings(off);
  return off;
}

/** Set once the call volume has gone to the new default on this computer (0.8.5). */
const VOLUME_HALF_ONCE_KEY = "flux-speaker-volume-half-once";

/**
 * The call volume starts at 50% from 0.8.5 (100% was too loud). Settings saved before then that
 * still hold the old default, 100%, go to 50% once; any other volume someone chose stays.
 */
function volumeHalfOnce(settings: AudioSettings): AudioSettings {
  try {
    if (localStorage.getItem(VOLUME_HALF_ONCE_KEY)) return settings;
    localStorage.setItem(VOLUME_HALF_ONCE_KEY, "1");
  } catch {
    return settings;
  }
  if (settings.speakerVolume !== 1) return settings;
  const half = { ...settings, speakerVolume: DEFAULT_SETTINGS.speakerVolume };
  saveAudioSettings(half);
  return half;
}

export function loadAudioSettings(): AudioSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const saved = raw ? withSavedTypes(fromModelChoice(JSON.parse(raw))) : {};
    if (saved.pushToTalk !== undefined) return volumeHalfOnce(gatingOffOnce({ ...DEFAULT_SETTINGS, ...saved }));
    // Settings from before the switch: decided once from the key, and kept from then on.
    const settings = { ...DEFAULT_SETTINGS, ...saved, pushToTalk: pushToTalkKeyWasBound() };
    saveAudioSettings(settings);
    return volumeHalfOnce(gatingOffOnce(settings));
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveAudioSettings(settings: AudioSettings) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch { /* storage full or unavailable: the setting still applies for this run */ }
}

const VOLUMES_KEY = "flux-participant-volumes";

/**
 * How loud each person plays here, by user id (0 to 2; 1 is as they come and isn't stored). Kept
 * across launches, so a friend set to 53% stays at 53%.
 */
export function loadParticipantVolumes(): Record<string, number> {
  try {
    const saved = JSON.parse(localStorage.getItem(VOLUMES_KEY) ?? "{}") as unknown;
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
    const volumes: Record<string, number> = {};
    for (const [userId, volume] of Object.entries(saved)) {
      if (typeof volume === "number" && Number.isFinite(volume) && volume >= 0 && volume <= 2 && volume !== 1) volumes[userId] = volume;
    }
    return volumes;
  } catch {
    return {};
  }
}

/** How loud a streamer's stream plays here, and whether it is muted (their voice has its own volume). */
export interface StreamVolume {
  /** 0 to 2; 1 is as it comes. */
  volume: number;
  muted: boolean;
}

export const STREAM_VOLUME_DEFAULT: StreamVolume = { volume: 1, muted: false };

const STREAM_VOLUMES_KEY = "flux-stream-volumes";

/** Each streamer's stream volume, by user id, kept across launches (100% and unmuted isn't stored). */
export function loadStreamVolumes(): Record<string, StreamVolume> {
  try {
    const saved = JSON.parse(localStorage.getItem(STREAM_VOLUMES_KEY) ?? "{}") as unknown;
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
    const out: Record<string, StreamVolume> = {};
    for (const [userId, value] of Object.entries(saved as Record<string, unknown>)) {
      if (!value || typeof value !== "object") continue;
      const { volume, muted } = value as Partial<StreamVolume>;
      if (typeof volume !== "number" || !Number.isFinite(volume) || volume < 0 || volume > 2) continue;
      out[userId] = { volume, muted: muted === true };
    }
    return out;
  } catch {
    return {};
  }
}

export function saveStreamVolumes(volumes: Record<string, StreamVolume>) {
  const kept = Object.fromEntries(Object.entries(volumes).filter(([, v]) => v.volume !== 1 || v.muted));
  try {
    localStorage.setItem(STREAM_VOLUMES_KEY, JSON.stringify(kept));
  } catch { /* storage full or unavailable: the volume still applies for this run */ }
}

/** What a stream's audio plays at, before the call's own volume: its volume, or 0 muted. */
export function streamLevel(v: StreamVolume | undefined): number {
  return v ? (v.muted ? 0 : v.volume) : 1;
}

export function saveParticipantVolumes(volumes: Record<string, number>) {
  const kept = Object.fromEntries(Object.entries(volumes).filter(([, v]) => v !== 1));
  try {
    localStorage.setItem(VOLUMES_KEY, JSON.stringify(kept));
  } catch { /* storage full or unavailable: the volume still applies for this run */ }
}
