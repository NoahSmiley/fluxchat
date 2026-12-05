import { useEffect, useId, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useVoiceStore } from "@/stores/voice/index.js";
import { useNativeVoiceStore } from "@/stores/voice/native.js";
import { useKeybindsStore } from "@/stores/keybinds.js";
import { Select, Slider, type SelectOption } from "@/components/ui/index.js";
import { IntroExitSounds } from "./IntroExitSounds.js";
import { MicTest, NoiseModelRow, ms, useNativeDevices } from "./NativeVoiceSettings.js";
import { SettingsError, SettingsRow, SettingsSection, ToggleRow } from "./SettingsSection.js";
import { useVoiceSettingsEnv } from "./voiceEnv.js";

interface DeviceOption {
  id: string;
  name: string;
  isDefault?: boolean;
}

/** The browser's media devices (web client). */
function useMediaDevices(enabled: boolean) {
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  useEffect(() => {
    if (!enabled) return;
    const refresh = () => navigator.mediaDevices.enumerateDevices().then(setDevices).catch(() => {});
    refresh();
    navigator.mediaDevices.addEventListener("devicechange", refresh);
    return () => navigator.mediaDevices.removeEventListener("devicechange", refresh);
  }, [enabled]);
  const pick = (kind: MediaDeviceKind, fallback: string): DeviceOption[] => devices
    // The browser lists its own "default" entry; the Select already offers the system default.
    .filter((d) => d.kind === kind && d.deviceId !== "default")
    .map((d) => ({ id: d.deviceId, name: d.label || `${fallback} ${d.deviceId.slice(0, 8)}` }));
  return { inputs: pick("audioinput", "Microphone"), outputs: pick("audiooutput", "Speaker") };
}

function VolumeRow({ label, value, onChange }: { label: string; value: number; onChange: (value: number) => void }) {
  const id = useId();
  return (
    <SettingsRow label={label} htmlFor={id}>
      <Slider
        id={id}
        className="settings-slider"
        min={0}
        max={200}
        value={Math.round(value * 100)}
        onChange={(percent) => onChange(percent / 100)}
        showValue
        formatValue={(percent) => `${percent}%`}
      />
    </SettingsRow>
  );
}

/** What the engine opened the device at: "48 kHz, mono, 10 ms buffer". */
function formatStream(stream: { sampleRate: number; channels: number; bufferFrames: number | null }) {
  const parts = [`${stream.sampleRate / 1000} kHz`, stream.channels === 1 ? "mono" : stream.channels === 2 ? "stereo" : `${stream.channels} channels`];
  if (stream.bufferFrames) parts.push(`${ms((stream.bufferFrames / stream.sampleRate) * 1000)} ms buffer`);
  return parts.join(", ");
}

function DeviceRow({ kind, devices, value, onChange }: {
  kind: "input" | "output";
  devices: DeviceOption[];
  value: string;
  onChange: (deviceId: string) => void;
}) {
  const id = useId();
  const { native } = useVoiceSettingsEnv();
  const status = useNativeVoiceStore((s) => s.deviceStatus);
  const stream = native ? status?.[kind] : null;
  const error = native ? status?.[kind === "input" ? "inputError" : "outputError"] : null;
  const fellBack = native && !!status?.[kind === "input" ? "inputFallback" : "outputFallback"];

  // A saved device that is gone shows (and works) as the system default.
  const known = devices.some((d) => d.id === value) ? value : "";
  const options: SelectOption<string>[] = [
    { value: "", label: "System default" },
    ...devices.map((d) => ({ value: d.id, label: d.name, description: d.isDefault ? "The system default now" : undefined })),
  ];

  return (
    <SettingsRow
      label="Device"
      htmlFor={id}
      description={stream ? `${stream.deviceName}: ${formatStream(stream)}` : undefined}
      below={(error || fellBack) && (
        error
          ? <SettingsError>{error}</SettingsError>
          : <p className="settings-note">The chosen device is unavailable, so the system default is in use.</p>
      )}
    >
      <Select id={id} value={known} onChange={onChange} options={options} width={260} />
    </SettingsRow>
  );
}

/**
 * The native engine's speech gate opens when its speech probability passes 0.35 + 0.5 x
 * sensitivity (crates/flux-voice/src/settings.rs). The meter maps the probability onto the
 * slider's scale, so the fill crosses the thumb exactly when the gate opens.
 */
const GATE_MIN = 0.35;
const GATE_SPAN = 0.5;

function GateMeter({ probability, open }: { probability: number; open: boolean }) {
  const position = Math.min(Math.max((probability - GATE_MIN) / GATE_SPAN, 0), 1);
  return (
    <div className="gate-meter" data-open={open || undefined}>
      <div
        className="gate-meter-track"
        role="meter"
        aria-label="Speech detected"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(probability * 100)}
        aria-valuetext={`${Math.round(probability * 100)}% speech, ${open ? "sending" : "not sending"}`}
      >
        <div className="gate-meter-fill" style={{ "--gate-fill": position }} />
      </div>
      <span className="gate-meter-state">{open ? "Live" : "Idle"}</span>
    </div>
  );
}

/** The gate meter on the engine's stats (2 Hz in a call, 10 Hz in the mic test); the row around it doesn't follow them. */
function LiveGateMeter() {
  const { probability, open } = useNativeVoiceStore(useShallow((s) => ({
    probability: s.stats?.speechProbability ?? 0, open: !!s.stats?.gateOpen,
  })));
  return <GateMeter probability={probability} open={open} />;
}

function SensitivityRow() {
  const { native } = useVoiceSettingsEnv();
  const { sensitivity, updateAudioSetting, inCall } = useVoiceStore(useShallow((s) => ({
    sensitivity: s.audioSettings.sensitivity, updateAudioSetting: s.updateAudioSetting, inCall: !!s.connectedChannelId,
  })));
  // Live only while the engine runs: in a call or during the mic test.
  const live = useNativeVoiceStore((s) => !!(native && s.stats?.running && (inCall || (s.micTest && s.stats.micTest))));
  const id = useId();

  return (
    <SettingsRow
      label="Sensitivity"
      htmlFor={id}
      alignTop
      description={
        <>
          How sure Flux must be that you are speaking before it sends your voice. Left picks up whispers, right needs a clear voice.
          {native && !live && " Run the mic test to see your voice against it."}
        </>
      }
    >
      <div className="gate-control">
        <Slider
          id={id}
          min={0}
          max={1}
          step={0.05}
          value={sensitivity}
          onChange={(v) => updateAudioSetting("sensitivity", v)}
          showValue
          formatValue={(v) => `${Math.round(v * 100)}%`}
        />
        {live && <LiveGateMeter />}
      </div>
    </SettingsRow>
  );
}

export function VoiceTab() {
  const { audioSettings, updateAudioSetting } = useVoiceStore(useShallow((s) => ({
    audioSettings: s.audioSettings, updateAudioSetting: s.updateAudioSetting,
  })));
  const pushToTalk = useKeybindsStore((s) => s.keybinds.some((kb) => kb.action === "push-to-talk" && kb.key !== null));
  // In the desktop app voice runs in the native engine, which has its own devices and models.
  const { native } = useVoiceSettingsEnv();
  const browserDevices = useMediaDevices(!native);
  const nativeDevices = useNativeDevices(native);
  const devices = native ? nativeDevices : browserDevices;

  return (
    <>
      <SettingsSection label="Input">
        <DeviceRow
          kind="input"
          devices={devices.inputs}
          value={audioSettings.audioInputDeviceId}
          onChange={(id) => updateAudioSetting("audioInputDeviceId", id)}
        />
        <VolumeRow label="Volume" value={audioSettings.micVolume ?? 1} onChange={(v) => updateAudioSetting("micVolume", v)} />
      </SettingsSection>

      <SettingsSection label="Output">
        <DeviceRow
          kind="output"
          devices={devices.outputs}
          value={audioSettings.audioOutputDeviceId}
          onChange={(id) => updateAudioSetting("audioOutputDeviceId", id)}
        />
        <VolumeRow label="Volume" value={audioSettings.speakerVolume ?? 1} onChange={(v) => updateAudioSetting("speakerVolume", v)} />
      </SettingsSection>

      <SettingsSection label="Processing">
        {native ? (
          <NoiseModelRow />
        ) : (
          <ToggleRow
            label="Noise suppression"
            description="Your browser's noise suppression"
            checked={!!audioSettings.noiseSuppression}
            onChange={(v) => updateAudioSetting("noiseSuppression", v)}
          />
        )}
        <ToggleRow
          label="Echo cancellation"
          description="Keeps others from hearing themselves through your speakers"
          checked={audioSettings.echoCancellation}
          onChange={(v) => updateAudioSetting("echoCancellation", v)}
        />
        <ToggleRow
          label="Automatic gain control"
          description="Evens out your volume as you move closer to or away from the mic"
          checked={audioSettings.autoGainControl}
          onChange={(v) => updateAudioSetting("autoGainControl", v)}
        />
        {!native && (
          <ToggleRow
            label="Adaptive bitrate"
            description="Lowers quality when the network is struggling"
            checked={audioSettings.adaptiveBitrate}
            onChange={(v) => updateAudioSetting("adaptiveBitrate", v)}
          />
        )}
      </SettingsSection>

      {native && (
        <SettingsSection label="Mic test">
          <MicTest />
        </SettingsSection>
      )}

      <SettingsSection label="Voice activity">
        <ToggleRow
          label="Voice gating"
          description={pushToTalk ? "Push to talk is bound, so the gate stands down and the key decides." : "Only send your voice while you are speaking"}
          checked={audioSettings.voiceGating}
          onChange={(v) => updateAudioSetting("voiceGating", v)}
        />
        {audioSettings.voiceGating && <SensitivityRow />}
      </SettingsSection>

      <IntroExitSounds />
    </>
  );
}
