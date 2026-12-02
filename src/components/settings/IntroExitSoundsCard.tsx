import { useRef, useState } from "react";
import { Upload, Play, Square, Trash2 } from "lucide-react";
import { useAuthStore } from "@/stores/auth.js";
import * as api from "@/lib/api/index.js";
import { dbg } from "@/lib/debug.js";
import { API_BASE } from "@/lib/serverUrl.js";
import { audioBufferToWav, WaveformCanvas } from "@/components/music/SoundboardWaveform.js";
import { SettingsCard } from "./SettingsCard.js";

const MAX_DURATION_SEC = 10;
const ACCEPTED_FORMATS = ".mp3,.wav,.ogg,.webm,.aac";
const PREVIEW_VOLUME = 0.5;

async function decodeAudio(file: File): Promise<AudioBuffer> {
  const ctx = new AudioContext();
  try {
    return await ctx.decodeAudioData(await file.arrayBuffer());
  } finally {
    ctx.close();
  }
}

async function trim(buffer: AudioBuffer, startSec: number, endSec: number): Promise<AudioBuffer> {
  const frames = Math.floor(endSec * buffer.sampleRate) - Math.floor(startSec * buffer.sampleRate);
  if (frames >= buffer.length) return buffer;
  const offline = new OfflineAudioContext(buffer.numberOfChannels, frames, buffer.sampleRate);
  const source = offline.createBufferSource();
  source.buffer = buffer;
  source.connect(offline.destination);
  source.start(0, startSec, endSec - startSec);
  return offline.startRendering();
}

function SoundSection({ label, currentUrl, onSave, onRemove }: {
  label: string;
  currentUrl?: string | null;
  onSave: (attachmentId: string) => Promise<void>;
  onRemove: () => Promise<void>;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const previewRef = useRef<HTMLAudioElement | null>(null);
  const [buffer, setBuffer] = useState<AudioBuffer | null>(null);
  const [startSec, setStartSec] = useState(0);
  const [endSec, setEndSec] = useState(0);
  const [saving, setSaving] = useState(false);
  const [previewing, setPreviewing] = useState(false);

  async function load(file: File) {
    try {
      const decoded = await decodeAudio(file);
      setBuffer(decoded);
      setStartSec(0);
      setEndSec(Math.min(decoded.duration, MAX_DURATION_SEC));
    } catch (e) {
      dbg("settings", "Could not decode sound file", e);
    }
  }

  async function save() {
    if (!buffer) return;
    setSaving(true);
    try {
      const wav = audioBufferToWav(await trim(buffer, startSec, endSec));
      const attachment = await api.uploadFile(new File([wav], "sound.wav", { type: "audio/wav" }));
      await onSave(attachment.id);
      setBuffer(null);
    } catch (e) {
      dbg("settings", "Saving sound failed", e);
    } finally {
      setSaving(false);
    }
  }

  function stopPreview() {
    previewRef.current?.pause();
    previewRef.current = null;
    setPreviewing(false);
  }

  async function togglePreview() {
    if (previewRef.current) return stopPreview();
    if (!currentUrl) return;
    try {
      const res = await fetch(`${API_BASE}${currentUrl}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blobUrl = URL.createObjectURL(await res.blob());
      const audio = new Audio(blobUrl);
      audio.volume = PREVIEW_VOLUME;
      const finish = () => {
        URL.revokeObjectURL(blobUrl);
        stopPreview();
      };
      audio.onended = finish;
      audio.onerror = finish;
      previewRef.current = audio;
      setPreviewing(true);
      await audio.play();
    } catch (e) {
      dbg("settings", "Sound preview failed", e);
      stopPreview();
    }
  }

  return (
    <div className="settings-sound-section">
      <div className="settings-sound-header">
        <div className="settings-sound-info">
          <span className="settings-row-label">{label}</span>
          <span className="settings-row-desc">{!buffer && (currentUrl ? "Custom sound set" : "Default chime")}</span>
        </div>
        <div className="settings-sound-actions">
          {currentUrl && (
            <>
              <button className="settings-sound-icon-btn" onClick={togglePreview} title={previewing ? "Stop" : "Preview"}>
                {previewing ? <Square size={14} /> : <Play size={14} />}
              </button>
              <button className="settings-sound-icon-btn settings-sound-icon-btn--danger" onClick={onRemove} title="Remove">
                <Trash2 size={14} />
              </button>
            </>
          )}
          <button className="btn-small" onClick={() => fileRef.current?.click()}>
            <Upload size={12} /> {currentUrl ? "Replace" : "Upload"}
          </button>
        </div>
      </div>
      <input
        ref={fileRef}
        type="file"
        accept={ACCEPTED_FORMATS}
        hidden
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) load(file);
          e.target.value = "";
        }}
      />
      {buffer && (
        <div className="settings-sound-editor">
          <WaveformCanvas
            audioBuffer={buffer}
            startSec={startSec}
            endSec={endSec}
            duration={buffer.duration}
            onStartChange={setStartSec}
            onEndChange={(v) => setEndSec(Math.min(v, startSec + MAX_DURATION_SEC))}
          />
          <div className="settings-sound-editor-actions">
            <span className="settings-row-desc">{(endSec - startSec).toFixed(1)}s / {MAX_DURATION_SEC}s max</span>
            <div className="settings-sound-editor-btns">
              <button className="btn-small" onClick={() => setBuffer(null)}>Cancel</button>
              <button className="btn-small btn-primary" onClick={save} disabled={saving}>
                {saving ? "Saving..." : "Save"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export function IntroExitSoundsCard() {
  const user = useAuthStore((s) => s.user);
  const updateProfile = useAuthStore((s) => s.updateProfile);

  return (
    <SettingsCard title="Join & Leave Sounds">
      <p className="settings-row-desc settings-card-intro">
        Custom sounds that play when you join or leave a voice channel. Other participants hear your sound. Max {MAX_DURATION_SEC} seconds.
      </p>
      <SoundSection
        label="Intro Sound (Join)"
        currentUrl={user?.introSoundUrl}
        onSave={(id) => updateProfile({ introSoundAttachmentId: id })}
        onRemove={() => updateProfile({ introSoundAttachmentId: null })}
      />
      <SoundSection
        label="Exit Sound (Leave)"
        currentUrl={user?.exitSoundUrl}
        onSave={(id) => updateProfile({ exitSoundAttachmentId: id })}
        onRemove={() => updateProfile({ exitSoundAttachmentId: null })}
      />
    </SettingsCard>
  );
}
