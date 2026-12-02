import { useEffect, useRef, useState } from "react";
import { Play, X, Upload } from "lucide-react";
import * as api from "@/lib/api/index.js";
import type { SoundboardSound, CustomEmoji } from "@/types/shared.js";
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
      <div className="soundboard-add-header">
        <h3>Add Sound</h3>
        <button className="icon-btn" onClick={onCancel}><X size={16} /></button>
      </div>

      {error && <div className="auth-error">{error}</div>}

      <div className="settings-row settings-row-col">
        <span className="settings-row-label">Audio File</span>
        <span className="settings-row-desc">MP3, WAV, OGG, WebM, AAC — max {MAX_DURATION_S} seconds (or trim below)</span>
        {!audioFile ? (
          <label className="soundboard-file-label">
            <Upload size={14} /> Choose audio file
            <input
              type="file"
              accept="audio/mpeg,audio/wav,audio/ogg,audio/webm,audio/aac"
              style={{ display: "none" }}
              onChange={(e) => { const f = e.target.files?.[0]; if (f) handleAudioPick(f); }}
            />
          </label>
        ) : (
          <div className="soundboard-file-picked">
            <span>{audioFile.name}</span>
            <button className="icon-btn" onClick={() => { setAudioFile(null); setAudioBuffer(null); }}><X size={12} /></button>
          </div>
        )}
      </div>

      {audioBuffer && duration > MAX_DURATION_S && (
        <div className="settings-row settings-row-col">
          <span className="settings-row-label">Trim Selection (file is {duration.toFixed(1)}s)</span>
          <WaveformCanvas
            audioBuffer={audioBuffer}
            startSec={startSec}
            endSec={endSec}
            duration={duration}
            onStartChange={setStartSec}
            onEndChange={setEndSec}
          />
          <span className={`trim-duration-label${selectionTooLong ? " over" : ""}`}>
            Selected: {selection.toFixed(1)}s / {MAX_DURATION_S.toFixed(1)}s max
          </span>
        </div>
      )}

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

      <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
        {audioBuffer && (
          <button className="btn-small" onClick={handlePreview} disabled={selectionTooLong}>
            <Play size={12} /> {previewing ? "Stop" : "Preview"}
          </button>
        )}
        <button
          className="btn-small btn-primary"
          onClick={handleSave}
          disabled={saving || !audioBuffer || !name.trim() || selectionTooLong}
        >
          {saving ? "Saving..." : "Save Sound"}
        </button>
      </div>
    </div>
  );
}
