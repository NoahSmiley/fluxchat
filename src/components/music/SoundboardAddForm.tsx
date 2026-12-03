import { useEffect, useRef, useState } from "react";
import { Play, Square, Upload, X } from "lucide-react";
import * as api from "@/lib/api/index.js";
import type { SoundboardSound, CustomEmoji } from "@/types/shared.js";
import { Button, IconButton } from "@/components/ui/index.js";
import { SettingsError, SettingsRow, SettingsSection } from "@/components/settings/SettingsSection.js";
import { audioBufferToWav, decodeAudioFile, trimAudioBuffer, WaveformCanvas } from "./SoundboardWaveform.js";
import { SoundboardFields } from "./SoundboardFields.js";

const MAX_DURATION_S = 10;

interface SoundboardAddFormProps {
  serverId: string;
  customEmojis: CustomEmoji[];
  onSave: (sound: SoundboardSound) => void;
  onCancel: () => void;
}

export function SoundboardAddForm({ serverId, customEmojis, onSave, onCancel }: SoundboardAddFormProps) {
  const [audioFile, setAudioFile] = useState<File | null>(null);
  const [audioBuffer, setAudioBuffer] = useState<AudioBuffer | null>(null);
  const [startSec, setStartSec] = useState(0);
  const [endSec, setEndSec] = useState(MAX_DURATION_S);
  const [name, setName] = useState("");
  const [emoji, setEmoji] = useState("");
  const [volume, setVolume] = useState(0.8);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [previewing, setPreviewing] = useState(false);
  const previewCtxRef = useRef<AudioContext | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => () => { previewCtxRef.current?.close(); }, []);

  const duration = audioBuffer?.duration ?? 0;
  const selection = endSec - startSec;
  const selectionTooLong = selection > MAX_DURATION_S;

  async function handleAudioPick(file: File) {
    setAudioFile(file);
    setError("");
    try {
      const decoded = await decodeAudioFile(file);
      setAudioBuffer(decoded);
      setStartSec(0);
      setEndSec(Math.min(decoded.duration, MAX_DURATION_S));
    } catch {
      setAudioFile(null);
      setError("Could not read that audio file");
    }
  }

  function stopPreview() {
    previewCtxRef.current?.close();
    previewCtxRef.current = null;
    setPreviewing(false);
  }

  function handlePreview() {
    if (!audioBuffer) return;
    if (previewing) {
      stopPreview();
      return;
    }
    const ctx = new AudioContext();
    const gain = ctx.createGain();
    gain.gain.value = volume;
    gain.connect(ctx.destination);
    const source = ctx.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(gain);
    source.onended = () => { if (previewCtxRef.current === ctx) stopPreview(); };
    source.start(0, startSec, selection);
    previewCtxRef.current = ctx;
    setPreviewing(true);
  }

  async function handleSave() {
    if (!audioBuffer || !audioFile) return;
    if (!name.trim()) { setError("Name is required"); return; }
    if (selectionTooLong) { setError(`Selection must be ${MAX_DURATION_S} seconds or less`); return; }

    setSaving(true);
    setError("");
    try {
      const clip = await trimAudioBuffer(audioBuffer, startSec, endSec);
      const wavFile = new File([audioBufferToWav(clip)], `${name.trim().replace(/\s+/g, "_")}.wav`, { type: "audio/wav" });
      const attachment = await api.uploadFile(wavFile);
      onSave(await api.createSoundboardSound(serverId, {
        name: name.trim(),
        emoji: emoji.trim() || undefined,
        audioAttachmentId: attachment.id,
        volume,
      }));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save sound");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="soundboard-add-form">
      {error && <SettingsError>{error}</SettingsError>}

      <SettingsSection label="Add sound">
        <SettingsRow
          label="Audio file"
          description={audioFile ? audioFile.name : `MP3, WAV, OGG, WebM or AAC. Up to ${MAX_DURATION_S} seconds, or trim a longer file.`}
          below={audioBuffer && duration > MAX_DURATION_S && (
            <div className="sound-editor">
              <WaveformCanvas
                audioBuffer={audioBuffer}
                startSec={startSec}
                endSec={endSec}
                duration={duration}
                onStartChange={setStartSec}
                onEndChange={setEndSec}
              />
              <div className="sound-editor-bar">
                <span className="sound-editor-length" data-over={selectionTooLong || undefined}>
                  {selection.toFixed(1)} s <span className="sound-editor-max">of {MAX_DURATION_S.toFixed(1)} s max from a {duration.toFixed(1)} s file. Drag the edges to trim.</span>
                </span>
              </div>
            </div>
          )}
        >
          {!audioFile ? (
            <Button icon={<Upload />} onClick={() => fileRef.current?.click()}>Choose file</Button>
          ) : (
            <IconButton size="sm" label="Remove file" icon={<X />} onClick={() => { setAudioFile(null); setAudioBuffer(null); }} />
          )}
          <input
            ref={fileRef}
            type="file"
            accept="audio/mpeg,audio/wav,audio/ogg,audio/webm,audio/aac"
            hidden
            onChange={(e) => { const f = e.target.files?.[0]; if (f) handleAudioPick(f); e.target.value = ""; }}
          />
        </SettingsRow>

        <SoundboardFields
          serverId={serverId}
          customEmojis={customEmojis}
          name={name}
          emoji={emoji}
          volume={volume}
          onNameChange={setName}
          onEmojiChange={setEmoji}
          onVolumeChange={setVolume}
        />
      </SettingsSection>

      <div className="settings-form-actions">
        <Button variant="ghost" onClick={onCancel}>Cancel</Button>
        {audioBuffer && (
          <Button icon={previewing ? <Square /> : <Play />} onClick={handlePreview} disabled={selectionTooLong}>
            {previewing ? "Stop" : "Preview"}
          </Button>
        )}
        <Button variant="primary" onClick={handleSave} disabled={!audioBuffer || !name.trim() || selectionTooLong} loading={saving}>
          Save sound
        </Button>
      </div>
    </div>
  );
}
