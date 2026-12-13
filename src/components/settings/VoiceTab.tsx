import { useEffect, useId, useState } from "react";
import { copyDiagnostics } from "@/lib/diagnostics.js";
import { useShallow } from "zustand/react/shallow";
import { useVoiceStore } from "@/stores/voice/index.js";
import { useNativeVoiceStore, type NativeDevice } from "@/stores/voice/native.js";
import { useKeybindsStore } from "@/stores/keybinds.js";
import { useMusicStore } from "@/stores/music/index.js";
import { Appear, Button, Select, Slider, type SelectOption } from "@/components/ui/index.js";
import { GlobalKeyAccessRow } from "./GlobalKeyAccessRow.js";
import { KeybindField, RecordingError } from "./KeybindsTab.js";
import { IntroExitSounds } from "./IntroExitSounds.js";
import { MicTest, NoiseSuppressionRow, ms, useNativeDevices } from "./NativeVoiceSettings.js";
import { SettingsError, SettingsRow, SettingsSection, ToggleRow } from "./SettingsSection.js";

function VolumeRow({ label, description, value, onChange }: {
  label: string;
  description?: string;
  value: number;
  onChange: (value: number) => void;
}) {
  const id = useId();
  return (
    <SettingsRow label={label} description={description} htmlFor={id}>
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
  devices: NativeDevice[];
  value: string;
  onChange: (deviceId: string) => void;
}) {
  const id = useId();
  const status = useNativeVoiceStore((s) => s.deviceStatus);
  const stream = status?.[kind];
  const error = status?.[kind === "input" ? "inputError" : "outputError"];
  const fellBack = !!status?.[kind === "input" ? "inputFallback" : "outputFallback"];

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
  const { sensitivity, updateAudioSetting, inCall } = useVoiceStore(useShallow((s) => ({
    sensitivity: s.audioSettings.sensitivity, updateAudioSetting: s.updateAudioSetting, inCall: !!s.connectedChannelId,
  })));
  // Live only while the engine runs: in a call or during the mic test.
  const live = useNativeVoiceStore((s) => !!(s.stats?.running && (inCall || (s.micTest && s.stats.micTest))));
  const id = useId();

  return (
    <SettingsRow
      label="Sensitivity"
      htmlFor={id}
      alignTop
      description={
        <>
          How sure Flux must be that you are speaking before it sends your voice. Left picks up whispers, right needs a clear voice.
          {!live && " Run the mic test to see your voice against it."}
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

/**
 * The push to talk switch, with its key right under it. On with no key, the key is being recorded,
 * and voice activity carries on until one is set; the row says so.
 */
function PushToTalkRows() {
  const { on, setPushToTalk } = useVoiceStore(useShallow((s) => ({
    on: s.audioSettings.pushToTalk, setPushToTalk: s.setPushToTalk,
  })));
  const entry = useKeybindsStore((s) => s.keybinds.find((kb) => kb.action === "push-to-talk"));
  const recording = useKeybindsStore((s) => s.recording === "push-to-talk");
  const keyDescription = entry?.key
    ? "Hold it to talk, in Flux or in another app."
    : recording
      ? "Press the key or mouse button you want to hold. Escape cancels."
      : "Push to talk starts once a key is set. Until then your voice is sent as before.";
  return (
    <>
      <ToggleRow
        label="Push to talk"
        description="Send your voice only while you hold a key"
        checked={on}
        onChange={setPushToTalk}
      />
      {/* It drops in under the switch as push to talk turns on, and slides back up as it turns off. */}
      <Appear show={on && !!entry}>
        {on && entry && (
          <SettingsRow label="Key" description={keyDescription} className="ui-drop">
            <KeybindField entry={entry} />
          </SettingsRow>
        )}
      </Appear>
      {on && <RecordingError />}
      <GlobalKeyAccessRow />
      {on && <DiagnosticsRow />}
    </>
  );
}

/** For a key that does nothing on someone's computer: what each step did, ready to paste. */
function DiagnosticsRow() {
  const [copied, setCopied] = useState(false);
  return (
    <SettingsRow label="Key not working?" description="Copy what Flux saw of it, to paste into a bug report.">
      <Button
        onClick={() => {
          void copyDiagnostics().then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 2000);
          });
        }}
      >
        {copied ? "Copied" : "Copy diagnostics"}
      </Button>
    </SettingsRow>
  );
}

export function VoiceTab() {
  const { audioSettings, updateAudioSetting } = useVoiceStore(useShallow((s) => ({
    audioSettings: s.audioSettings, updateAudioSetting: s.updateAudioSetting,
  })));
  const pushToTalk = useKeybindsStore((s) => audioSettings.pushToTalk && s.keybinds.some((kb) => kb.action === "push-to-talk" && kb.key !== null));
  const devices = useNativeDevices();

  // Leaving the tab (or closing settings) abandons a half-recorded key.
  useEffect(() => () => useKeybindsStore.getState().stopRecording(), []);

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
        <VolumeRow
          label="Volume"
          description="Everything the call plays: voices, room music, sounds and streams"
          value={audioSettings.speakerVolume ?? 1}
          onChange={(v) => updateAudioSetting("speakerVolume", v)}
        />
      </SettingsSection>

      <SettingsSection label="Processing">
        <NoiseSuppressionRow />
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
      </SettingsSection>

      <SettingsSection label="Mic test">
        <MicTest />
      </SettingsSection>

      <SettingsSection label="Push to talk">
        <PushToTalkRows />
      </SettingsSection>

      <SettingsSection label="Voice activity">
        <ToggleRow
          label="Voice gating"
          description={pushToTalk ? "Push to talk is on, so the key decides when you are heard." : "Only send your voice while you are speaking"}
          checked={audioSettings.voiceGating}
          onChange={(v) => updateAudioSetting("voiceGating", v)}
        />
        {audioSettings.voiceGating && !pushToTalk && <SensitivityRow />}
      </SettingsSection>

      <SettingsSection label="Room music">
        <LosslessRow />
        <MatchingRow />
      </SettingsSection>

      <SettingsSection label="Push to talk sounds">
        <ToggleRow
          label="Push to talk on"
          description="A soft tick as your mic opens: pressing push to talk, or letting go of push to mute"
          checked={audioSettings.pushToTalkOnSound}
          onChange={(v) => updateAudioSetting("pushToTalkOnSound", v)}
        />
        <ToggleRow
          label="Push to talk off"
          description="A soft tick as your mic closes: letting go of push to talk, or pressing push to mute"
          checked={audioSettings.pushToTalkOffSound}
          onChange={(v) => updateAudioSetting("pushToTalkOffSound", v)}
        />
      </SettingsSection>

      <IntroExitSounds />
    </>
  );
}

/** The same choice as the switch in a room's player. */
function LosslessRow() {
  const { lossless, setLossless } = useMusicStore(useShallow((s) => ({ lossless: s.lossless, setLossless: s.setLossless })));
  return (
    <ToggleRow
      label="Lossless"
      description="CD-quality FLAC instead of Opus 256 kbps, while the room's upload allows it"
      checked={lossless}
      onChange={setLossless}
    />
  );
}

/** Every track at the same loudness: the gains the server measured, for everyone in the room. */
function MatchingRow() {
  const { matching, setMatching } = useMusicStore(useShallow((s) => ({ matching: s.matching, setMatching: s.setMatching })));
  return (
    <ToggleRow
      label="Volume matching"
      description="Plays every track at the same loudness, from the library or YouTube"
      checked={matching}
      onChange={setMatching}
    />
  );
}
