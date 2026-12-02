import { useState, type FormEvent } from "react";
import { Folder } from "lucide-react";
import type { Channel } from "@/types/shared.js";
import * as api from "@/lib/api/index.js";
import { useChatStore } from "@/stores/chat/index.js";
import { toChannelName } from "./ChannelSettingsModal.js";

const MAX_CATEGORY_DEPTH = 3;

/** How many categories enclose a channel created under `parentId`. */
function depthUnder(channels: Channel[], parentId: string | undefined): number {
  let depth = 0;
  for (let id = parentId; id; id = channels.find((c) => c.id === id)?.parentId ?? undefined) depth++;
  return depth;
}

export function CreateChannelModal({ serverId, parentId, onClose }: {
  serverId: string;
  parentId?: string;
  onClose: () => void;
}) {
  const canCreateCategory = useChatStore((s) => depthUnder(s.channels, parentId) < MAX_CATEGORY_DEPTH);
  const [name, setName] = useState("");
  const [type, setType] = useState<"text" | "category">("text");
  const [error, setError] = useState("");
  const [creating, setCreating] = useState(false);

  async function create(e: FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    setCreating(true);
    setError("");
    try {
      const channel = await api.createChannel(serverId, { name: name.trim(), type, ...(parentId && { parentId }) });
      // The channel_create event may have added it already.
      useChatStore.setState((s) => (s.channels.some((c) => c.id === channel.id) ? s : { channels: [...s.channels, channel] }));
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create channel");
      setCreating(false);
    }
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h3>Create Channel</h3>
        {error && <div className="auth-error">{error}</div>}

        <div className="channel-type-select">
          <button type="button" className={`channel-type-option ${type === "text" ? "selected" : ""}`} onClick={() => setType("text")}>
            # Text
          </button>
          {canCreateCategory && (
            <button type="button" className={`channel-type-option ${type === "category" ? "selected" : ""}`} onClick={() => setType("category")}>
              <Folder size={16} /> Category
            </button>
          )}
        </div>

        <form onSubmit={create}>
          <div className="field">
            <span>Channel Name</span>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(toChannelName(e.target.value))}
              placeholder={type === "category" ? "category-name" : "new-channel"}
              autoFocus
            />
          </div>
          <div className="modal-actions">
            <button type="button" className="btn-small" onClick={onClose}>Cancel</button>
            <button type="submit" className="btn-primary modal-submit" disabled={!name.trim() || creating}>
              {creating ? "Creating..." : "Create"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
