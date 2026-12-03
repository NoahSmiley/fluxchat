import { useState, useEffect } from "react";
import { Plus } from "lucide-react";
import * as api from "@/lib/api/index.js";
import type { SoundboardSound } from "@/types/shared.js";
import { useChatStore } from "@/stores/chat/index.js";
import { Button, Spinner } from "@/components/ui/index.js";
import { SettingsRow, SettingsSection } from "@/components/settings/SettingsSection.js";
import { SoundboardAddForm } from "./SoundboardAddForm.js";
import { SoundboardEditForm } from "./SoundboardEditForm.js";
import { SoundboardListItem } from "./SoundboardListItem.js";

/** Server settings tab for managing the server's soundboard. */
export function SoundboardTab({ serverId }: { serverId: string }) {
  const customEmojis = useChatStore((s) => s.customEmojis);
  const [sounds, setSounds] = useState<SoundboardSound[]>([]);
  const [loading, setLoading] = useState(true);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<SoundboardSound | null>(null);

  useEffect(() => {
    api.getSoundboardSounds(serverId)
      .then(setSounds)
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [serverId]);

  async function handleDelete(soundId: string) {
    try {
      await api.deleteSoundboardSound(serverId, soundId);
      setSounds((prev) => prev.filter((s) => s.id !== soundId));
    } catch { /* the sound stays listed */ }
  }

  if (editing) {
    return (
      <SoundboardEditForm
        serverId={serverId}
        sound={editing}
        customEmojis={customEmojis}
        onSave={(updated) => {
          setSounds((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
          setEditing(null);
        }}
        onCancel={() => setEditing(null)}
      />
    );
  }

  if (adding) {
    return (
      <SoundboardAddForm
        serverId={serverId}
        customEmojis={customEmojis}
        onSave={(sound) => {
          setSounds((prev) => [...prev, sound]);
          setAdding(false);
        }}
        onCancel={() => setAdding(false)}
      />
    );
  }

  return (
    <div className="soundboard-tab">
      <SettingsSection>
        <SettingsRow label="Server sounds" description="Short clips anyone in a room on this server can play, up to 10 seconds each.">
          <Button variant="primary" icon={<Plus />} onClick={() => setAdding(true)}>Add sound</Button>
        </SettingsRow>
      </SettingsSection>

      <SettingsSection label={loading ? "Sounds" : `${sounds.length} ${sounds.length === 1 ? "sound" : "sounds"}`}>
        {loading ? (
          <div className="settings-loading"><Spinner label="Loading sounds" /></div>
        ) : sounds.length === 0 ? (
          <p className="settings-footnote">No sounds yet.</p>
        ) : (
          sounds.map((sound) => (
            <SoundboardListItem
              key={sound.id}
              sound={sound}
              customEmojis={customEmojis}
              onEdit={setEditing}
              onDelete={handleDelete}
            />
          ))
        )}
      </SettingsSection>
    </div>
  );
}
