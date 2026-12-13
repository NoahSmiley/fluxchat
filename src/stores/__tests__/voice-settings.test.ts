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

  it("start with voice gating off, and turn it off once where it was saved on", () => {
    expect(DEFAULT_SETTINGS.voiceGating).toBe(false);
    expect(loadAudioSettings().voiceGating).toBe(false);
    localStorage.clear();
    // Saved by an older app, which had it on by default.
    save({ voiceGating: true, pushToTalk: false, micVolume: 0.5 });
    expect(loadAudioSettings()).toMatchObject({ voiceGating: false, micVolume: 0.5 });
    // Switched on again after that, it stays on.
    saveAudioSettings({ ...loadAudioSettings(), voiceGating: true });
    expect(loadAudioSettings().voiceGating).toBe(true);
  });

  it("start the call volume at 50%, and move a saved 100% there once", () => {
    expect(DEFAULT_SETTINGS.speakerVolume).toBe(0.5);
    expect(loadAudioSettings().speakerVolume).toBe(0.5);
    localStorage.clear();
    save({ speakerVolume: 1, pushToTalk: false });
    expect(loadAudioSettings().speakerVolume).toBe(0.5);
    // Turned back up after that, it stays.
    saveAudioSettings({ ...loadAudioSettings(), speakerVolume: 1 });
    expect(loadAudioSettings().speakerVolume).toBe(1);
    // A volume someone chose before is kept.
    localStorage.clear();
    save({ speakerVolume: 0.8, pushToTalk: false });
    expect(loadAudioSettings().speakerVolume).toBe(0.8);
  });

  it("read back what was saved", () => {
    saveAudioSettings({ ...DEFAULT_SETTINGS, noiseSuppression: false });
    expect(loadAudioSettings().noiseSuppression).toBe(false);
  });
});

describe("the push to talk switch, for settings saved before it", () => {
  beforeEach(() => localStorage.clear());

  const keybinds = (pushToTalk: string | null) => localStorage.setItem("flux-keybinds", JSON.stringify({
    state: {
      keybinds: [
        { action: "push-to-talk", key: pushToTalk, label: pushToTalk },
        { action: "toggle-mute", key: "KeyM", label: "M" },
      ],
    },
    version: 0,
  }));
  const saved = () => JSON.parse(localStorage.getItem("flux-audio-settings")!);

  it("starts on for someone with a push-to-talk key bound", () => {
    keybinds("Backquote");
    save({ micVolume: 0.5 });
    expect(loadAudioSettings()).toMatchObject({ pushToTalk: true, micVolume: 0.5 });
    // Decided once: clearing the key later doesn't turn it off behind their back.
    expect(saved().pushToTalk).toBe(true);
    keybinds(null);
    expect(loadAudioSettings().pushToTalk).toBe(true);
  });

  it("starts on with no settings saved at all, if the key was bound", () => {
    keybinds("KeyV");
    expect(loadAudioSettings().pushToTalk).toBe(true);
  });

  it("starts off for everyone else", () => {
    keybinds(null);
    expect(loadAudioSettings().pushToTalk).toBe(false);
    localStorage.clear();
    expect(loadAudioSettings().pushToTalk).toBe(false);
    localStorage.setItem("flux-keybinds", "not json");
    expect(loadAudioSettings().pushToTalk).toBe(false);
  });

  it("keeps the switch as it was set from then on", () => {
    keybinds("KeyV");
    saveAudioSettings({ ...DEFAULT_SETTINGS, pushToTalk: false });
    expect(loadAudioSettings().pushToTalk).toBe(false);
  });
});
