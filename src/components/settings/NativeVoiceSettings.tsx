import { useEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useVoiceStore } from "@/stores/voice/index.js";
import {
  nativeVoice, useNativeVoiceStore, type NativeDevice, type NativeModel,
} from "@/stores/voice/native.js";
import { dbg } from "@/lib/debug.js";
import { SettingsCard, SettingsRow } from "./SettingsCard.js";

/** The engine's devices, refreshed when it reports a change (plug, unplug, default moved). */
export function useNativeDevices(enabled: boolean): { inputs: NativeDevice[]; outputs: NativeDevice[] } {
  const devices = useNativeVoiceStore((s) => s.devices);
  useEffect(() => {
    if (!enabled) return;
    nativeVoice.devices()
      .then((list) => useNativeVoiceStore.setState({ devices: list }))
      .catch((e) => dbg("voice", "Listing audio devices failed", e));
  }, [enabled]);
  return devices ?? { inputs: [], outputs: [] };
}

function useNativeModels(): NativeModel[] {
  const [models, setModels] = useState<NativeModel[]>([]);
  useEffect(() => {
    nativeVoice.models().then(setModels).catch((e) => dbg("voice", "Listing noise models failed", e));
  }, []);
  return models;
}

const ms = (v: number) => (v < 0.1 ? v.toFixed(2) : v < 10 ? v.toFixed(1) : v.toFixed(0));

function modelLabel(m: NativeModel) {
  const tag = m.isDefault ? " (default)" : m.isLight ? " (light)" : "";
  return `${m.name}${tag}${m.available ? "" : " (unavailable)"}`;
}

function modelDescription(m: NativeModel) {
  if (m.id === "off") return m.description;
  return `${m.description}. Adds ${ms(m.latencyMs)} ms of delay and takes about ${ms(m.cpuMs)} ms of processing per 10 ms of audio.`;
}

/** The noise model picker: what each model costs, and why the default was replaced if it was. */
export function NoiseModelRow() {
  const { noiseModel, setNoiseModel } = useVoiceStore(useShallow((s) => ({
    noiseModel: s.audioSettings.noiseModel,
    setNoiseModel: s.setNoiseModel,
  })));
  const { fallback, error } = useNativeVoiceStore(useShallow((s) => ({ fallback: s.modelFallback, error: s.modelError })));
  const models = useNativeModels();
  const selected = models.find((m) => m.id === noiseModel);

  return (
    <div className="settings-row">
      <div className="settings-row-info">
        <span className="settings-row-label">Noise Suppression</span>
        <span className="settings-row-desc">
          {selected ? modelDescription(selected) : "Removes background noise from your microphone"}
        </span>
        {selected?.note && <span className="settings-row-desc">{selected.note}</span>}
        {fallback && <span className="settings-row-desc voice-model-fallback">{fallback}</span>}
        {error && <span className="settings-row-error">{error}</span>}
      </div>
      <select
        className="settings-select"
        value={noiseModel}
        onChange={(e) => setNoiseModel(e.target.value)}
        aria-label="Noise suppression model"
      >
        {models.map((m) => (
          <option key={m.id} value={m.id} disabled={!m.available}>{modelLabel(m)}</option>
        ))}
      </select>
    </div>
  );
}

function LevelMeter({ label, dbfs }: { label: string; dbfs: number | undefined }) {
  // -60 dBFS (silence) to 0 dBFS (full scale).
  const fraction = dbfs === undefined ? 0 : Math.min(Math.max((dbfs + 60) / 60, 0), 1);
  return (
    <div className="voice-meter-row">
      <span className="voice-meter-label">{label}</span>
      <div className="voice-meter" role="meter" aria-label={label} aria-valuemin={-60} aria-valuemax={0} aria-valuenow={Math.round(dbfs ?? -60)}>
        <div className="voice-meter-fill" style={{ width: `${(fraction * 100).toFixed(1)}%` }} />
      </div>
    </div>
  );
}

/** Plays the processed microphone back (in or out of a call) to compare noise models. */
export function MicTestCard() {
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const runningRef = useRef(false);
  const stats = useNativeVoiceStore((s) => s.stats);

  // Leaving the settings stops the test.
  useEffect(() => () => {
    if (runningRef.current) nativeVoice.micTest(false).catch(() => {});
  }, []);

  async function toggle() {
    const next = !running;
    setError(null);
    setRunning(next);
    runningRef.current = next;
    try {
      await nativeVoice.micTest(next);
    } catch (e) {
      setRunning(false);
      runningRef.current = false;
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  const models = useNativeModels();
  const live = running && stats?.micTest ? stats : null;
  const modelName = models.find((m) => m.id === live?.model)?.name ?? live?.model;
  return (
    <SettingsCard
      title="Mic Test"
      description="Hear your microphone after processing. Use headphones, and switch the noise model while it runs to compare."
    >
      <SettingsRow
        label={running ? "Playing your microphone back" : "Hear yourself"}
        description={live
          ? `Processing with ${modelName}: ${ms(live.processMs)} ms per 10 ms of audio on this computer (peak ${ms(live.processMaxMs)} ms)`
          : "Processed exactly as the others hear you"}
      >
        <button className={`btn-small ${running ? "" : "btn-primary"}`} onClick={toggle}>
          {running ? "Stop Test" : "Start Test"}
        </button>
      </SettingsRow>
      {error && <div className="settings-row-error">{error}</div>}
      {running && (
        <>
          <LevelMeter label="Microphone" dbfs={live?.inputDbfs} />
          <LevelMeter label="After processing" dbfs={live?.processedDbfs} />
        </>
      )}
    </SettingsCard>
  );
}
