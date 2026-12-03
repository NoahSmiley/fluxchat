/**
 * Dev-only fixture views of the settings sheet in states a browser can't reach on its own: the
 * desktop app's native voice engine (devices, models, a running mic test, live levels), the
 * updater's states, a linked Spotify account. Each renders the real components with fixture data
 * seeded into their stores. Open /src/dev/settings-fixtures.html?view=voice on the dev server;
 * the production build never includes this page.
 */
import { useEffect, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/inter/opsz.css";
import "../styles/base.css";
import "../styles/layout-main.css";
import "../components/settings/styles/settings-layout.css";
import "../components/settings/styles/settings-controls.css";
import "../components/settings/styles/settings-appearance.css";
import "../components/modals/styles/modals-base.css";
import "../components/modals/styles/modals-specific.css";
import "../components/music/styles/soundboard-tab.css";
import { initThemeApplicator } from "@/lib/applyTheme.js";
import { useAuthStore } from "@/stores/auth.js";
import { useKeybindsStore } from "@/stores/keybinds.js";
import { useSpotifyStore } from "@/stores/spotify/index.js";
import { useUIStore } from "@/stores/ui.js";
import { useNativeVoiceStore, type NativeModel, type NativeStats } from "@/stores/voice/native.js";
import { LIMINAL_THEME } from "@/lib/themes.js";
import { SettingsSheet, type SettingsTab } from "@/components/SettingsModal.js";
import { AppearanceTab } from "@/components/settings/AppearanceTab.js";
import { DebugTab } from "@/components/settings/DebugTab.js";
import { KeybindsTab } from "@/components/settings/KeybindsTab.js";
import { SpotifyTab } from "@/components/settings/SpotifyTab.js";
import { UpdatesPage, type UpdaterView } from "@/components/settings/UpdatesTab.js";
import { VoiceTab } from "@/components/settings/VoiceTab.js";
import { VoiceSettingsEnvContext } from "@/components/settings/voiceEnv.js";

// The engine's catalogue as crates/flux-voice/src/models.rs reports it.
const MODELS: NativeModel[] = [
  { id: "dpdfnet2", name: "DPDFNet-2", latencyMs: 50, cpuMs: 3.94, description: "Best quality, keeps speech intact under keyboard noise", available: true, isDefault: true, isLight: false, note: null },
  { id: "deepfilternet3", name: "DeepFilterNet3", latencyMs: 30, cpuMs: 0.652, description: "Light: for slower computers", available: true, isDefault: false, isLight: true, note: null },
  { id: "rnnoise", name: "RNNoise", latencyMs: 10, cpuMs: 0.027, description: "Lightest neural model, removes less noise", available: true, isDefault: false, isLight: false, note: null },
  { id: "webrtc", name: "WebRTC", latencyMs: 0, cpuMs: 0.008, description: "Classic statistical suppressor", available: true, isDefault: false, isLight: false, note: null },
  { id: "off", name: "Off", latencyMs: 0, cpuMs: 0, description: "No noise suppression", available: true, isDefault: false, isLight: false, note: null },
];

const INPUT = { deviceId: "mic-1", deviceName: "Shure MV7+", sampleRate: 48000, channels: 1, bufferFrames: 480 };
const OUTPUT = { deviceId: "out-1", deviceName: "AirPods Pro", sampleRate: 48000, channels: 2, bufferFrames: 512 };
const DEVICE_STATUS = { input: INPUT, output: OUTPUT, inputError: null, outputError: null, inputFallback: false, outputFallback: false, aecDelayMs: 12 };

function stats(t: number, overrides: Partial<NativeStats> = {}): NativeStats {
  // A talking voice: syllables at about 4 Hz under a slower phrase envelope.
  const phrase = 0.6 + 0.4 * Math.sin(t * 0.9);
  const syllable = 0.55 + 0.45 * Math.abs(Math.sin(t * 12.5));
  const level = phrase * syllable;
  const inputDbfs = -54 + level * 42;
  const speech = Math.min(0.99, 0.05 + level * 1.05);
  return {
    running: true, micTest: true, connection: null,
    inputDbfs, processedDbfs: inputDbfs - 4 - (1 - level) * 10, playbackDbfs: -90,
    speechProbability: speech, voiceActive: speech > 0.6, transmitting: speech > 0.6,
    model: "dpdfnet2", switching: false, noiseFallback: null,
    captureLatencyMs: 50, processMs: 1.84 + 0.2 * Math.sin(t * 3), processMaxMs: 3.1,
    echo: { erlDb: 18.2, erleDb: 24.6, delayMs: 12, residualEchoLikelihood: 0.02 },
    aecDelayMs: 12, inputLatencyMs: 10.7, outputLatencyMs: 14.2,
    playoutBufferMs: 42, playoutTargetMs: 40, driftPpm: -12, playoutUnderruns: 3, playoutConcealedMs: 60,
    playoutTrimmedMs: 120, playoutInsertedMs: 80, playoutLeadMs: 10, deviceUnderruns: 0, playoutPulls: 48210, pulledSources: 2, limiterBlocks: 0,
    gateOpen: speech > 0.6, gateOpenings: 214, prerollFrames: 642, inputOverflows: 0, echoReferenceDropped: 0,
    framesSent: 184_220, sendFailures: 0, remoteTracks: 3, devices: DEVICE_STATUS,
    ...overrides,
  };
}

/** Feeds the store a fresh engine snapshot at the mic test's 10 Hz, starting from a fixed time. */
function useLiveStats(overrides: Partial<NativeStats> = {}, startAt = 1.2) {
  useEffect(() => {
    const started = performance.now();
    const tick = () => useNativeVoiceStore.setState({ stats: stats(startAt + (performance.now() - started) / 1000, overrides) });
    tick();
    const timer = setInterval(tick, 100);
    return () => clearInterval(timer);
    // Fixture setup: runs once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}

const nativeEnv = { native: true, models: MODELS };

function Sheet({ tab, children }: { tab: SettingsTab; children: ReactNode }) {
  return (
    <SettingsSheet open onClose={() => {}} tab={tab} onSelect={() => {}} serverName="Flux">
      {children}
    </SettingsSheet>
  );
}

function NativeVoice() {
  useLiveStats();
  return (
    <VoiceSettingsEnvContext.Provider value={nativeEnv}>
      <Sheet tab="voice">
        <VoiceTab />
      </Sheet>
    </VoiceSettingsEnvContext.Provider>
  );
}

function NativeDebug() {
  useLiveStats({ micTest: false, connection: "connected" });
  return (
    <VoiceSettingsEnvContext.Provider value={nativeEnv}>
      <Sheet tab="debug">
        <DebugTab />
      </Sheet>
    </VoiceSettingsEnvContext.Provider>
  );
}

const updater = (state: Partial<UpdaterView>): UpdaterView => ({
  status: "idle", version: null, progress: 0, error: null,
  checkForUpdate: async () => {}, downloadAndInstall: async () => {}, relaunch: async () => {},
  ...state,
});

const VIEWS: Record<string, () => ReactNode> = {
  voice: () => <NativeVoice />,
  "voice-problems": () => <NativeVoice />,
  debug: () => <NativeDebug />,
  "updates-available": () => <Sheet tab="updates"><UpdatesPage updater={updater({ status: "available", version: "0.6.0" })} /></Sheet>,
  "updates-downloading": () => <Sheet tab="updates"><UpdatesPage updater={updater({ status: "downloading", version: "0.6.0", progress: 62 })} /></Sheet>,
  "updates-ready": () => <Sheet tab="updates"><UpdatesPage updater={updater({ status: "ready", version: "0.6.0", progress: 100 })} /></Sheet>,
  "updates-error": () => <Sheet tab="updates"><UpdatesPage updater={updater({ status: "error", error: "Could not reach github.com: the request timed out after 30 s" })} /></Sheet>,
  "spotify-linked": () => <Sheet tab="spotify"><SpotifyTab /></Sheet>,
  "spotify-waiting": () => <Sheet tab="spotify"><SpotifyTab /></Sheet>,
  keybinds: () => <Sheet tab="keybinds"><KeybindsTab /></Sheet>,
  "appearance-custom": () => <Sheet tab="appearance"><AppearanceTab /></Sheet>,
  "appearance-many": () => <Sheet tab="appearance"><AppearanceTab /></Sheet>,
};

/** Store state each view starts from. */
function seed(view: string) {
  useAuthStore.setState({
    loading: false,
    user: { id: "u1", email: "noah@athion.me", username: "noah", ringStyle: "default", ringSpin: false, introSoundUrl: "/files/intro.wav" },
  });
  useNativeVoiceStore.setState({
    devices: {
      inputs: [{ id: "mic-1", name: "Shure MV7+", isDefault: true }, { id: "mic-2", name: "MacBook Pro Microphone", isDefault: false }],
      outputs: [{ id: "out-1", name: "AirPods Pro", isDefault: false }, { id: "out-2", name: "MacBook Pro Speakers", isDefault: true }],
    },
    deviceStatus: DEVICE_STATUS,
    micTest: view === "voice" || view === "voice-problems",
  });
  if (view === "voice-problems") {
    useNativeVoiceStore.setState({
      modelFallback: "DPDFNet-2 could not keep up on this computer (6.2 ms per 10 ms of audio), so Flux switched to DeepFilterNet3.",
      modelError: "Loading DPDFNet-2 failed: models/dpdfnet2.onnx is missing",
      deviceStatus: { ...DEVICE_STATUS, inputError: "Shure MV7+ was unplugged", outputFallback: true },
    });
  }
  if (view === "spotify-linked") useSpotifyStore.setState({ account: { linked: true, displayName: "Noah Smiley" } });
  if (view === "spotify-waiting") useSpotifyStore.setState({ account: { linked: false }, polling: true, oauthError: "Spotify did not answer. Try again." });
  if (view === "keybinds") {
    useKeybindsStore.setState({
      keybinds: [
        { action: "push-to-talk", key: "KeyV", label: "V" },
        { action: "push-to-mute", key: null, label: null },
        { action: "toggle-mute", key: "F13", label: "F13" },
        { action: "toggle-deafen", key: null, label: null },
      ],
      recording: "toggle-deafen",
    });
  }
  if (view === "appearance-custom" || view === "appearance-many") {
    const custom = (id: string, name: string, accent: string) => ({ type: "custom" as const, id, name, colors: { ...LIMINAL_THEME.colors, "--accent": accent } });
    const themes = view === "appearance-custom"
      ? [custom("custom-1", "Graphite", "#22d3ee")]
      : [custom("custom-1", "Graphite", "#22d3ee"), custom("custom-2", "Ember", "#f59e0b"), custom("custom-3", "Moss", "#84cc16")];
    useUIStore.setState({ customThemes: themes, activeTheme: { type: "custom", id: "custom-1" } });
  }
}

const view = new URLSearchParams(location.search).get("view") ?? "voice";
seed(view);
initThemeApplicator();
const render = VIEWS[view];
createRoot(document.getElementById("root")!).render(
  render ? render() : <p style={{ padding: 24 }}>Views: {Object.keys(VIEWS).join(", ")}</p>,
);
