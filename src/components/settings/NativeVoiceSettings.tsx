import { useEffect, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useVoiceStore } from "@/stores/voice/index.js";
import {
  nativeVoice, useNativeVoiceStore, type NativeDevice, type NoiseOffReason,
} from "@/stores/voice/native.js";
import { dbg } from "@/lib/debug.js";
import { Button } from "@/components/ui/index.js";
import { SettingsError, SettingsRow, ToggleRow } from "./SettingsSection.js";
import { LevelMeter, MeterScale } from "./LevelMeter.js";

/** The engine's devices, refreshed when it reports a change (plug, unplug, default moved). */
export function useNativeDevices(): { inputs: NativeDevice[]; outputs: NativeDevice[] } {
  const devices = useNativeVoiceStore((s) => s.devices);
  useEffect(() => {
    nativeVoice.devices()
      .then((list) => useNativeVoiceStore.setState({ devices: list }))
      .catch((e) => dbg("voice", "Listing audio devices failed", e));
  }, []);
  return devices ?? { inputs: [], outputs: [] };
}

/** Milliseconds, to the precision that matters at that size. */
export const ms = (v: number) => (v < 0.1 ? v.toFixed(2) : v < 10 ? v.toFixed(1) : v.toFixed(0));

/** Why noise suppression is off although it is on, under its switch. */
const OFF_NOTE: Record<NoiseOffReason, string> = {
  unavailable: "Off for this session: its model couldn't load.",
  tooSlow: "Off for this session: this computer couldn't keep up with it.",
};

/** Noise suppression on or off, and why it is off when it should be on. */
export function NoiseSuppressionRow() {
  const { on, updateAudioSetting } = useVoiceStore(useShallow((s) => ({
    on: s.audioSettings.noiseSuppression,
    updateAudioSetting: s.updateAudioSetting,
  })));
  const { off, error } = useNativeVoiceStore(useShallow((s) => ({ off: s.noiseOff, error: s.noiseError })));
  const note = on && off ? OFF_NOTE[off] : null;

  return (
    <ToggleRow
      label="Noise suppression"
      description="Removes background noise from your microphone, typing included. Adds 50 ms of delay."
      checked={on}
      onChange={(v) => updateAudioSetting("noiseSuppression", v)}
      below={(note || error) && (
        <div className="settings-notes">
          {note && <p className="settings-note">{note}</p>}
          {error && <SettingsError>{error}</SettingsError>}
        </div>
      )}
    />
  );
}

/** Plays the processed microphone back (in or out of a call), to hear what noise suppression does. */
export function MicTest() {
  const running = useNativeVoiceStore((s) => s.micTest);
  const [error, setError] = useState<string | null>(null);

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
      description="Your microphone after processing, exactly as others hear it. Use headphones, and turn noise suppression off and on while it runs to compare."
      alignTop
      below={(running || error) && (
        <>
          {error && <SettingsError>{error}</SettingsError>}
          {running && <MicTestReadout />}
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
 * The mic test's instruments: input and processed levels, and what the processing costs on this
 * computer. It follows the engine's stats (10 Hz in the test) itself, so the row around it doesn't.
 */
function MicTestReadout() {
  const stats = useNativeVoiceStore((s) => (s.micTest && s.stats?.micTest ? s.stats : null));
  return (
    <div className="mic-test">
      <div className="level-meters">
        <LevelMeter label="Input" dbfs={stats?.inputDbfs} />
        <LevelMeter label="Processed" dbfs={stats?.processedDbfs} />
        <MeterScale />
      </div>
      <dl className="readout">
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
