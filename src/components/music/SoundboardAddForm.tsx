import { useEffect, useRef, useState } from "react";
import { ArrowLeft, Play, Square, Upload, X } from "lucide-react";
import * as api from "@/lib/api/index.js";
import type { SoundboardSound, CustomEmoji } from "@/types/shared.js";
import { Button, IconButton } from "@/components/ui/index.js";
import { audioBufferToWav, decodeAudioFile, trimAudioBuffer, WaveformCanvas } from "./SoundboardWaveform.js";
import { SoundboardFields, SoundboardRow } from "./SoundboardFields.js";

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
  const fileInputRef = useRef<HTMLInputElement>(null);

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
      setError("That file could not be read as audio.");
    }
  }

  function clearAudio() {
    stopPreview();
    setAudioFile(null);
    setAudioBuffer(null);
    if (fileInputRef.current) fileInputRef.current.value = "";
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
    if (!name.trim()) { setError("Give the sound a name."); return; }
    if (selectionTooLong) { setError(`Select ${MAX_DURATION_S} seconds or less.`); return; }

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
      setError(err instanceof Error ? err.message : "The sound could not be saved.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="sb-form">
      <div className="sb-form-head">
        <IconButton size="sm" label="Back to sounds" icon={<ArrowLeft />} onClick={onCancel} />
        <h2 className="sb-form-title">Add sound</h2>
      </div>

      <div className="sb-rows">
        <SoundboardRow
          label="Audio file"
          description={`MP3, WAV, OGG, WebM or AAC. Up to ${MAX_DURATION_S} seconds; trim a longer file below.`}
        >
          <input
            ref={fileInputRef}
            type="file"
            accept="audio/mpeg,audio/wav,audio/ogg,audio/webm,audio/aac"
            hidden
            onChange={(e) => { const f = e.target.files?.[0]; if (f) void handleAudioPick(f); }}
          />
          {audioFile ? (
            <span className="sb-file">
              <span className="sb-file-name" title={audioFile.name}>{audioFile.name}</span>
              {duration > 0 && <span className="sb-file-length">{duration.toFixed(1)} s</span>}
              <IconButton size="sm" label="Remove file" icon={<X />} onClick={clearAudio} />
            </span>
          ) : (
            <Button variant="secondary" icon={<Upload />} onClick={() => fileInputRef.current?.click()}>
              Choose file
            </Button>
          )}
        </SoundboardRow>

        {audioBuffer && duration > MAX_DURATION_S && (
          <div className="sb-trim">
            <div className="sb-row-text">
              <span className="sb-row-label">Trim</span>
              <span className="sb-row-desc">Drag the edges to choose up to {MAX_DURATION_S} seconds.</span>
            </div>
            <WaveformCanvas
              audioBuffer={audioBuffer}
              startSec={startSec}
              endSec={endSec}
              duration={duration}
              onStartChange={setStartSec}
              onEndChange={setEndSec}
            />
            <span className="sb-trim-length" data-over={selectionTooLong || undefined}>
              {selection.toFixed(1)} s selected, {MAX_DURATION_S.toFixed(1)} s at most
            </span>
          </div>
        )}

        <SoundboardFields
          customEmojis={customEmojis}
          name={name}
          emoji={emoji}
          volume={volume}
          onNameChange={setName}
          onEmojiChange={setEmoji}
          onVolumeChange={setVolume}
        />
      </div>

      {error && <p className="sb-error" role="alert">{error}</p>}

      <div className="sb-form-actions">
        <Button variant="ghost" onClick={onCancel}>Cancel</Button>
        {audioBuffer && (
          <Button variant="secondary" icon={previewing ? <Square /> : <Play />} onClick={handlePreview} disabled={selectionTooLong}>
            {previewing ? "Stop" : "Preview"}
          </Button>
        )}
        <Button
          variant="primary"
          onClick={handleSave}
          loading={saving}
          disabled={!audioBuffer || !name.trim() || selectionTooLong}
        >
          Save sound
        </Button>
      </div>
    </div>
  );
}
