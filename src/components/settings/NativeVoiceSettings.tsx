import { useEffect, useId, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useVoiceStore } from "@/stores/voice/index.js";
import {
  nativeVoice, useNativeVoiceStore, type NativeDevice, type NativeModel,
} from "@/stores/voice/native.js";
import { dbg } from "@/lib/debug.js";
import { Button, Select, type SelectOption } from "@/components/ui/index.js";
import { SettingsError, SettingsRow } from "./SettingsSection.js";
import { LevelMeter, MeterScale } from "./LevelMeter.js";
import { useVoiceSettingsEnv } from "./voiceEnv.js";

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
  const given = useVoiceSettingsEnv().models;
  const [models, setModels] = useState<NativeModel[]>([]);
  useEffect(() => {
    if (given) return;
    nativeVoice.models().then(setModels).catch((e) => dbg("voice", "Listing noise models failed", e));
  }, [given]);
  return given ?? models;
}

/** Milliseconds, to the precision that matters at that size. */
export const ms = (v: number) => (v < 0.1 ? v.toFixed(2) : v < 10 ? v.toFixed(1) : v.toFixed(0));

function modelLabel(m: NativeModel) {
  const tag = m.isDefault ? " (default)" : m.isLight ? " (light)" : "";
  return `${m.name}${tag}${m.available ? "" : " (unavailable)"}`;
}

function modelCost(m: NativeModel) {
  const delay = m.latencyMs > 0 ? `${ms(m.latencyMs)} ms delay` : "no added delay";
  return `${delay}, ${ms(m.cpuMs)} ms per 10 ms of audio`;
}

function modelDescription(m: NativeModel) {
  if (m.id === "off") return m.description;
  const delay = m.latencyMs > 0 ? `Adds ${ms(m.latencyMs)} ms of delay` : "Adds no delay";
  return `${m.description}. ${delay} and takes about ${ms(m.cpuMs)} ms of processing per 10 ms of audio.`;
}

/** The noise model picker: what each model costs, and why the default was replaced if it was. */
export function NoiseModelRow() {
  const { noiseModel, setNoiseModel } = useVoiceStore(useShallow((s) => ({
    noiseModel: s.audioSettings.noiseModel,
    setNoiseModel: s.setNoiseModel,
  })));
  const { fallback, error } = useNativeVoiceStore(useShallow((s) => ({ fallback: s.modelFallback, error: s.modelError })));
  const models = useNativeModels();
  const id = useId();
  const selected = models.find((m) => m.id === noiseModel);
  const options: SelectOption<string>[] = models.map((m) => ({
    value: m.id,
    label: modelLabel(m),
    description: m.id === "off" ? m.description : `${m.description}. ${modelCost(m)}.`,
    disabled: !m.available,
  }));

  const notes = (selected?.note || fallback || error) && (
    <div className="settings-notes">
      {selected?.note && <p className="settings-note">{selected.note}</p>}
      {fallback && <p className="settings-note">{fallback}</p>}
      {error && <SettingsError>{error}</SettingsError>}
    </div>
  );

  return (
    <SettingsRow
      label="Noise suppression"
      htmlFor={id}
      description={selected ? modelDescription(selected) : "Removes background noise from your microphone"}
      alignTop
      below={notes}
    >
      <Select
        id={id}
        value={selected ? noiseModel : null}
        onChange={setNoiseModel}
        options={options}
        placeholder={models.length ? "Choose a model" : "Loading models"}
        width={240}
      />
    </SettingsRow>
  );
}

/** Plays the processed microphone back (in or out of a call) to compare noise models. */
export function MicTest() {
  const running = useNativeVoiceStore((s) => s.micTest);
  const [error, setError] = useState<string | null>(null);
  const models = useNativeModels();

  // Leaving the settings stops the test.
  useEffect(() => () => {
    if (!useNativeVoiceStore.getState().micTest) return;
    useNativeVoiceStore.setState({ micTest: false });
    nativeVoice.micTest(false).catch(() => {});
  }, []);

  async function toggle() {
    const next = !running;
    setError(null);
    useNativeVoiceStore.setState({ micTest: next });
    try {
      await nativeVoice.micTest(next);
    } catch (e) {
      useNativeVoiceStore.setState({ micTest: false });
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <SettingsRow
      label={running ? "Playing your microphone back" : "Hear yourself"}
      description="Your microphone after processing, exactly as others hear it. Use headphones, and switch the noise model while it runs to compare."
      alignTop
      below={(running || error) && (
        <>
          {error && <SettingsError>{error}</SettingsError>}
          {running && <MicTestReadout models={models} />}
        </>
      )}
    >
      <Button variant={running ? "secondary" : "primary"} onClick={toggle}>
        {running ? "Stop test" : "Start test"}
      </Button>
    </SettingsRow>
  );
}

/**
 * The mic test's instruments: input and processed levels, and what the model costs on this
 * computer. It follows the engine's stats (10 Hz in the test) itself, so the row around it doesn't.
 */
function MicTestReadout({ models }: { models: NativeModel[] }) {
  const stats = useNativeVoiceStore((s) => (s.micTest && s.stats?.micTest ? s.stats : null));
  const modelName = models.find((m) => m.id === stats?.model)?.name ?? stats?.model;
  return (
    <div className="mic-test">
      <div className="level-meters">
        <LevelMeter label="Input" dbfs={stats?.inputDbfs} />
        <LevelMeter label="Processed" dbfs={stats?.processedDbfs} />
        <MeterScale />
      </div>
      <dl className="readout">
        <div className="readout-cell">
          <dt className="type-2xs">Model</dt>
          <dd className="readout-text truncate">{modelName ?? "Starting"}</dd>
        </div>
        <div className="readout-cell">
          <dt className="type-2xs">Per 10 ms of audio</dt>
          <dd className="truncate">{stats ? `${ms(stats.processMs)} ms` : "–"}</dd>
        </div>
        <div className="readout-cell">
          <dt className="type-2xs">Peak</dt>
          <dd className="truncate">{stats ? `${ms(stats.processMaxMs)} ms` : "–"}</dd>
        </div>
        <div className="readout-cell">
          <dt className="type-2xs">Load</dt>
          <dd className="truncate">{stats ? `${Math.round(stats.processMs * 10)}%` : "–"}</dd>
        </div>
      </dl>
    </div>
  );
}
