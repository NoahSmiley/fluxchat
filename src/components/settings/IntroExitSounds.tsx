import { useRef, useState } from "react";
import { Play, Square, Trash2, Upload } from "lucide-react";
import { useAuthStore } from "@/stores/auth.js";
import * as api from "@/lib/api/index.js";
import { dbg } from "@/lib/debug.js";
import { API_BASE } from "@/lib/serverUrl.js";
import { audioBufferToWav, WaveformCanvas } from "@/components/music/SoundboardWaveform.js";
import { Button, IconButton } from "@/components/ui/index.js";
import { SettingsRow, SettingsSection } from "./SettingsSection.js";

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

function SoundRow({ label, when, currentUrl, onSave, onRemove }: {
  label: string;
  /** "join" or "leave": completes "Plays for everyone in the room when you ..." */
  when: string;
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

  const length = endSec - startSec;
  return (
    <SettingsRow
      label={label}
      description={`${currentUrl ? "Your sound" : "The default chime"}. Plays for everyone in the room when you ${when}.`}
      below={buffer && (
        <div className="sound-editor">
          <WaveformCanvas
            audioBuffer={buffer}
            startSec={startSec}
            endSec={endSec}
            duration={buffer.duration}
            onStartChange={setStartSec}
            onEndChange={(v) => setEndSec(Math.min(v, startSec + MAX_DURATION_SEC))}
          />
          <div className="sound-editor-bar">
            <span className="sound-editor-length">
              {length.toFixed(1)} s <span className="sound-editor-max">of {MAX_DURATION_SEC} s max. Drag the edges to trim.</span>
            </span>
            <div className="settings-actions">
              <Button size="sm" variant="ghost" onClick={() => setBuffer(null)}>Cancel</Button>
              <Button size="sm" variant="primary" onClick={save} loading={saving}>Save</Button>
            </div>
          </div>
        </div>
      )}
    >
      <div className="settings-actions">
        {currentUrl && (
          <>
            <IconButton size="sm" label={previewing ? "Stop" : "Play"} icon={previewing ? <Square /> : <Play />} onClick={togglePreview} />
            <IconButton size="sm" label="Use the default chime" icon={<Trash2 />} onClick={onRemove} />
          </>
        )}
        <Button size="sm" icon={<Upload />} onClick={() => fileRef.current?.click()}>
          {currentUrl ? "Replace" : "Upload"}
        </Button>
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
    </SettingsRow>
  );
}

export function IntroExitSounds() {
  const user = useAuthStore((s) => s.user);
  const updateProfile = useAuthStore((s) => s.updateProfile);

  return (
    <SettingsSection label="Join and leave sounds">
      <SoundRow
        label="Join sound"
        when="join"
        currentUrl={user?.introSoundUrl}
        onSave={(id) => updateProfile({ introSoundAttachmentId: id })}
        onRemove={() => updateProfile({ introSoundAttachmentId: null })}
      />
      <SoundRow
        label="Leave sound"
        when="leave"
        currentUrl={user?.exitSoundUrl}
        onSave={(id) => updateProfile({ exitSoundAttachmentId: id })}
        onRemove={() => updateProfile({ exitSoundAttachmentId: null })}
      />
    </SettingsSection>
  );
}
