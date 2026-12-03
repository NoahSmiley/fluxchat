import { useState, useEffect } from "react";
import { Plus } from "lucide-react";
import * as api from "@/lib/api/index.js";
import type { SoundboardSound } from "@/types/shared.js";
import { useChatStore } from "@/stores/chat/index.js";
import { Button, Dialog, Spinner } from "@/components/ui/index.js";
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
  const [deleting, setDeleting] = useState<SoundboardSound | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  useEffect(() => {
    api.getSoundboardSounds(serverId)
      .then(setSounds)
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [serverId]);

  async function confirmDelete() {
    if (!deleting) return;
    setDeleteBusy(true);
    try {
      await api.deleteSoundboardSound(serverId, deleting.id);
      setSounds((prev) => prev.filter((s) => s.id !== deleting.id));
      setDeleting(null);
    } catch { /* the sound stays listed */ } finally {
      setDeleteBusy(false);
    }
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

  const sorted = [...sounds].sort((a, b) => a.name.localeCompare(b.name));

  return (
    <div className="soundboard-tab">
      <div className="soundboard-tab-head">
        <p className="soundboard-tab-desc">
          Sounds anyone in a room on this server can play for everyone. Each is up to 10 seconds.
        </p>
        <Button variant="primary" size="sm" icon={<Plus />} onClick={() => setAdding(true)}>Add sound</Button>
      </div>

      {loading ? (
        <div className="soundboard-tab-status" role="status"><Spinner size={16} /></div>
      ) : sounds.length === 0 ? (
        <p className="soundboard-tab-status">No sounds yet.</p>
      ) : (
        <>
          <div className="soundboard-tab-label type-2xs">
            Sounds <span className="soundboard-tab-count">{sounds.length}</span>
          </div>
          <ul className="soundboard-list">
            {sorted.map((sound) => (
              <SoundboardListItem
                key={sound.id}
                sound={sound}
                customEmojis={customEmojis}
                onEdit={setEditing}
                onDelete={setDeleting}
              />
            ))}
          </ul>
        </>
      )}

      <Dialog
        open={!!deleting}
        onClose={() => setDeleting(null)}
        size="sm"
        title="Delete sound"
        footer={
          <>
            <Button variant="ghost" onClick={() => setDeleting(null)}>Cancel</Button>
            <Button variant="danger" loading={deleteBusy} onClick={confirmDelete}>Delete sound</Button>
          </>
        }
      >
        <p className="soundboard-tab-confirm">
          {deleting?.name} will be removed from the soundboard for everyone on this server.
        </p>
      </Dialog>
    </div>
  );
}
