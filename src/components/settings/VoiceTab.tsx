import { useEffect, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useVoiceStore } from "@/stores/voice/index.js";
import { isNativeVoice } from "@/stores/voice/native.js";
import { IntroExitSoundsCard } from "./IntroExitSoundsCard.js";
import { MicTestCard, NoiseModelRow, useNativeDevices } from "./NativeVoiceSettings.js";
import { SettingsCard, SettingsRow, ToggleSwitch } from "./SettingsCard.js";

interface DeviceOption {
  id: string;
  name: string;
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
    .filter((d) => d.kind === kind)
    .map((d) => ({ id: d.deviceId, name: d.label || `${fallback} ${d.deviceId.slice(0, 8)}` }));
  return { inputs: pick("audioinput", "Microphone"), outputs: pick("audiooutput", "Speaker") };
}

function VolumeSlider({ label, value, onChange }: { label: string; value: number; onChange: (value: number) => void }) {
  const percent = Math.round(value * 100);
  return (
    <SettingsRow label={label} description={`${percent}%`}>
      <input
        type="range"
        min={0}
        max={200}
        step={1}
        value={percent}
        onChange={(e) => onChange(parseInt(e.target.value) / 100)}
        className="settings-range"
      />
    </SettingsRow>
  );
}

function DeviceSelect({ label, devices, value, onChange }: {
  label: string;
  devices: DeviceOption[];
  value: string;
  onChange: (deviceId: string) => void;
}) {
  // A saved device that is gone shows (and works) as the system default.
  const known = devices.some((d) => d.id === value) ? value : "";
  return (
    <div className="voice-device-row">
      <label className="voice-device-label">{label}</label>
      <select className="settings-select voice-device-select" value={known} onChange={(e) => onChange(e.target.value)}>
        <option value="">System Default</option>
        {devices.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
      </select>
    </div>
  );
}

export function VoiceTab() {
  const { audioSettings, updateAudioSetting } = useVoiceStore(useShallow((s) => ({
    audioSettings: s.audioSettings, updateAudioSetting: s.updateAudioSetting,
  })));
  // In the desktop app voice runs in the native engine, which has its own devices and models.
  const native = isNativeVoice();
  const browserDevices = useMediaDevices(!native);
  const nativeDevices = useNativeDevices(native);
  const devices = native ? nativeDevices : browserDevices;

  return (
    <>
      <SettingsCard title="Volume">
        <VolumeSlider label="Microphone Volume" value={audioSettings.micVolume ?? 1} onChange={(v) => updateAudioSetting("micVolume", v)} />
        <VolumeSlider label="Speaker Volume" value={audioSettings.speakerVolume ?? 1} onChange={(v) => updateAudioSetting("speakerVolume", v)} />
      </SettingsCard>

      <SettingsCard title="Devices">
        <DeviceSelect
          label="Input Device"
          devices={devices.inputs}
          value={audioSettings.audioInputDeviceId}
          onChange={(id) => updateAudioSetting("audioInputDeviceId", id)}
        />
        <DeviceSelect
          label="Output Device"
          devices={devices.outputs}
          value={audioSettings.audioOutputDeviceId}
          onChange={(id) => updateAudioSetting("audioOutputDeviceId", id)}
        />
      </SettingsCard>

      <SettingsCard title="Audio Processing">
        {native ? (
          <NoiseModelRow />
        ) : (
          <SettingsRow label="Noise Suppression" description="Your browser's noise suppression">
            <ToggleSwitch checked={!!audioSettings.noiseSuppression} onChange={(v) => updateAudioSetting("noiseSuppression", v)} />
          </SettingsRow>
        )}
        <SettingsRow label="Echo Cancellation" description="Prevents echo when using speakers">
          <ToggleSwitch checked={audioSettings.echoCancellation} onChange={(v) => updateAudioSetting("echoCancellation", v)} />
        </SettingsRow>
        <SettingsRow label="Automatic Gain Control" description="Normalizes volume levels automatically">
          <ToggleSwitch checked={audioSettings.autoGainControl} onChange={(v) => updateAudioSetting("autoGainControl", v)} />
        </SettingsRow>
        {!native && (
          <SettingsRow label="Adaptive Bitrate" description="Adjusts quality based on network conditions">
            <ToggleSwitch checked={audioSettings.adaptiveBitrate} onChange={(v) => updateAudioSetting("adaptiveBitrate", v)} />
          </SettingsRow>
        )}
      </SettingsCard>

      {native && <MicTestCard />}

      <SettingsCard title="Voice Activity">
        <SettingsRow label="Voice Gating" description="Only transmit when speaking">
          <ToggleSwitch checked={audioSettings.voiceGating} onChange={(v) => updateAudioSetting("voiceGating", v)} />
        </SettingsRow>
        {audioSettings.voiceGating && (
          <SettingsRow label="Sensitivity" description="Left = most sensitive (picks up whispers), Right = least sensitive (need to be loud)">
            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={audioSettings.sensitivity}
              onChange={(e) => updateAudioSetting("sensitivity", parseFloat(e.target.value))}
              className="settings-range"
            />
          </SettingsRow>
        )}
      </SettingsCard>

      <IntroExitSoundsCard />
    </>
  );
}
