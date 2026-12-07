import { describe, it, expect, beforeEach } from "vitest";
import { loadAudioSettings, saveAudioSettings } from "@/stores/voice/settings.js";
import { DEFAULT_SETTINGS } from "@/stores/voice/types.js";

const save = (value: object) => localStorage.setItem("flux-audio-settings", JSON.stringify(value));

describe("saved voice settings", () => {
  beforeEach(() => localStorage.clear());

  it("start with noise suppression on", () => {
    expect(loadAudioSettings()).toEqual(DEFAULT_SETTINGS);
    expect(DEFAULT_SETTINGS.noiseSuppression).toBe(true);
  });

  it("land a noise model that is gone on the default, without an error", () => {
    for (const noiseModel of ["deepfilternet3", "rnnoise", "webrtc", "dpdfnet2"]) {
      save({ noiseModel, noiseModelManual: true, micVolume: 0.5 });
      const settings = loadAudioSettings();
      expect(settings).toMatchObject({ noiseSuppression: true, micVolume: 0.5 });
      expect(settings).not.toHaveProperty("noiseModel");
      expect(settings).not.toHaveProperty("noiseModelManual");
    }
  });

  it("keep noise suppression off when Off was picked", () => {
    save({ noiseModel: "off", noiseModelManual: true });
    expect(loadAudioSettings().noiseSuppression).toBe(false);
    // Unpicked, a saved model always meant the default.
    save({ noiseModel: "off", noiseModelManual: false });
    expect(loadAudioSettings().noiseSuppression).toBe(true);
  });

  // The owner's app had saved noise suppression as the old mode "krisp", which the engine refused
  // ("invalid type: string \"krisp\", expected a boolean") when he created a room.
  it("turn an old noise suppression mode into on or off", () => {
    for (const mode of ["krisp", "standard", "dpdfnet"]) {
      save({ noiseSuppression: mode, micVolume: 0.5 });
      expect(loadAudioSettings()).toMatchObject({ noiseSuppression: true, micVolume: 0.5 });
    }
    save({ noiseSuppression: "off" });
    expect(loadAudioSettings().noiseSuppression).toBe(false);
  });

  it("never hand the engine a setting of the wrong type", () => {
    save({ echoCancellation: "yes", sensitivity: "high", micVolume: null, voiceGating: false });
    const settings = loadAudioSettings();
    expect(settings).toMatchObject({
      echoCancellation: DEFAULT_SETTINGS.echoCancellation,
      sensitivity: DEFAULT_SETTINGS.sensitivity,
      micVolume: DEFAULT_SETTINGS.micVolume,
      voiceGating: false,
    });
    for (const [key, fallback] of Object.entries(DEFAULT_SETTINGS)) {
      expect(typeof settings[key as keyof typeof settings]).toBe(typeof fallback);
    }
  });

  it("read back what was saved", () => {
    saveAudioSettings({ ...DEFAULT_SETTINGS, noiseSuppression: false });
    expect(loadAudioSettings().noiseSuppression).toBe(false);
  });
});
