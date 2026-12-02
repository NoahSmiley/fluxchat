import { useEffect, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useVoiceStore } from "@/stores/voice/index.js";
import { IntroExitSoundsCard } from "./IntroExitSoundsCard.js";
import { SettingsCard, SettingsRow, ToggleSwitch } from "./SettingsCard.js";

function useMediaDevices() {
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  useEffect(() => {
    const refresh = () => navigator.mediaDevices.enumerateDevices().then(setDevices).catch(() => {});
    refresh();
    navigator.mediaDevices.addEventListener("devicechange", refresh);
    return () => navigator.mediaDevices.removeEventListener("devicechange", refresh);
  }, []);
  return devices;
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

function DeviceSelect({ label, fallbackName, devices, value, onChange }: {
  label: string;
  fallbackName: string;
  devices: MediaDeviceInfo[];
  value: string;
  onChange: (deviceId: string) => void;
}) {
  return (
    <div className="voice-device-row">
      <label className="voice-device-label">{label}</label>
      <select className="settings-select voice-device-select" value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">System Default</option>
        {devices.map((d) => (
          <option key={d.deviceId} value={d.deviceId}>{d.label || `${fallbackName} ${d.deviceId.slice(0, 8)}`}</option>
        ))}
      </select>
    </div>
  );
}

export function VoiceTab() {
  const { audioSettings, updateAudioSetting } = useVoiceStore(useShallow((s) => ({
    audioSettings: s.audioSettings, updateAudioSetting: s.updateAudioSetting,
  })));
  const devices = useMediaDevices();

  return (
    <>
      <SettingsCard title="Volume">
        <VolumeSlider label="Microphone Volume" value={audioSettings.micVolume ?? 1} onChange={(v) => updateAudioSetting("micVolume", v)} />
        <VolumeSlider label="Speaker Volume" value={audioSettings.speakerVolume ?? 1} onChange={(v) => updateAudioSetting("speakerVolume", v)} />
      </SettingsCard>

      <SettingsCard title="Devices">
        <DeviceSelect
          label="Input Device"
          fallbackName="Microphone"
          devices={devices.filter((d) => d.kind === "audioinput")}
          value={audioSettings.audioInputDeviceId}
          onChange={(id) => updateAudioSetting("audioInputDeviceId", id)}
        />
        <DeviceSelect
          label="Output Device"
          fallbackName="Speaker"
          devices={devices.filter((d) => d.kind === "audiooutput")}
          value={audioSettings.audioOutputDeviceId}
          onChange={(id) => updateAudioSetting("audioOutputDeviceId", id)}
        />
      </SettingsCard>

      <SettingsCard title="Audio Processing">
        <div className="settings-row">
          <div className="settings-row-info">
            <span className="settings-row-label">Noise Suppression</span>
            <span className="settings-row-desc">AI-based noise cancellation removes background noise in real time</span>
            <img src="/krisp-logo.png" alt="Powered by Krisp" className="krisp-logo" />
          </div>
          <ToggleSwitch checked={!!audioSettings.noiseSuppression} onChange={(v) => updateAudioSetting("noiseSuppression", v)} />
        </div>
        <SettingsRow label="Echo Cancellation" description="Prevents echo when using speakers">
          <ToggleSwitch checked={audioSettings.echoCancellation} onChange={(v) => updateAudioSetting("echoCancellation", v)} />
        </SettingsRow>
        <SettingsRow label="Automatic Gain Control" description="Normalizes volume levels automatically">
          <ToggleSwitch checked={audioSettings.autoGainControl} onChange={(v) => updateAudioSetting("autoGainControl", v)} />
        </SettingsRow>
        <SettingsRow label="Adaptive Bitrate" description="Adjusts quality based on network conditions">
          <ToggleSwitch checked={audioSettings.adaptiveBitrate} onChange={(v) => updateAudioSetting("adaptiveBitrate", v)} />
        </SettingsRow>
      </SettingsCard>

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
