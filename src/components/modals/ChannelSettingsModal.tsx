import { useState, type FormEvent } from "react";
import { AlertTriangle } from "lucide-react";
import type { Channel } from "@/types/shared.js";
import * as api from "@/lib/api/index.js";
import { useChatStore } from "@/stores/chat/index.js";

/** Channel names are lowercase with dashes for anything but letters, digits and underscores. */
export const toChannelName = (input: string) => input.toLowerCase().replace(/[^a-z0-9_-]/g, "-");

const errorMessage = (err: unknown, fallback: string) => (err instanceof Error ? err.message : fallback);

/** Deletes a channel and, if it was open, opens the first one left. */
export async function deleteChannel(serverId: string, channelId: string) {
  await api.deleteChannel(serverId, channelId);
  const { channels, activeChannelId, selectChannel } = useChatStore.getState();
  const remaining = channels.filter((c) => c.id !== channelId);
  useChatStore.setState({ channels: remaining });
  if (activeChannelId === channelId && remaining.length > 0) selectChannel(remaining[0].id);
}

/** Asks for the channel's name before deleting it. */
export function DeleteChannelDialog({ channel, serverId, onCancel, onDeleted }: {
  channel: Channel;
  serverId: string;
  onCancel: () => void;
  onDeleted: () => void;
}) {
  const [confirmText, setConfirmText] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState("");
  const isCategory = channel.type === "category";
  const matches = confirmText.toLowerCase() === channel.name.toLowerCase();

  async function remove() {
    setDeleting(true);
    try {
      await deleteChannel(serverId, channel.id);
      onDeleted();
    } catch (err) {
      setError(errorMessage(err, "Failed to delete channel"));
      setDeleting(false);
    }
  }

  return (
    <div className="modal-overlay delete-confirm-overlay" onClick={onCancel}>
      <div className="modal delete-confirm-modal" onClick={(e) => e.stopPropagation()}>
        <div className="delete-confirm-icon">
          <AlertTriangle size={32} />
        </div>
        <h3>Delete {isCategory ? "Category" : "Channel"}</h3>
        <p className="delete-confirm-text">
          Are you sure you want to delete <strong>#{channel.name}</strong>?{" "}
          {isCategory
            ? "All channels inside this category and their messages will be permanently removed."
            : "All messages in this channel will be permanently removed."}{" "}
          This action cannot be undone.
        </p>
        {error && <div className="auth-error">{error}</div>}
        <div className="delete-confirm-input">
          <label>Type <strong>{channel.name}</strong> to confirm</label>
          <input
            type="text"
            value={confirmText}
            onChange={(e) => setConfirmText(e.target.value)}
            placeholder={channel.name}
            autoFocus
          />
        </div>
        <div className="delete-confirm-actions">
          <button type="button" className="btn-small" onClick={onCancel}>Cancel</button>
          <button type="button" className="btn-danger" disabled={!matches || deleting} onClick={remove}>
            {deleting ? "Deleting..." : `Delete ${isCategory ? "Category" : "Channel"}`}
          </button>
        </div>
      </div>
    </div>
  );
}

export function ChannelSettingsModal({ channel, serverId, onClose }: {
  channel: Channel;
  serverId: string;
  onClose: () => void;
}) {
  const [name, setName] = useState(channel.name);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const noun = channel.type === "category" ? "Category" : "Channel";

  async function save(e: FormEvent) {
    e.preventDefault();
    const trimmed = name.trim();
    if (trimmed === channel.name) {
      onClose();
      return;
    }
    setSaving(true);
    setError("");
    try {
      const updated = await api.updateChannel(serverId, channel.id, { name: trimmed });
      useChatStore.setState((s) => ({ channels: s.channels.map((c) => (c.id === channel.id ? updated : c)) }));
      onClose();
    } catch (err) {
      setError(errorMessage(err, "Failed to update channel"));
      setSaving(false);
    }
  }

  return (
    <>
      <div className="modal-overlay channel-settings-modal" onClick={onClose}>
        <div className="modal" onClick={(e) => e.stopPropagation()}>
          <h3>{noun} Settings</h3>
          {error && <div className="auth-error">{error}</div>}
          <form onSubmit={save}>
            <div className="field">
              <span>{noun} Name</span>
              <input type="text" value={name} onChange={(e) => setName(toChannelName(e.target.value))} />
            </div>
            <div className="modal-actions">
              <button type="button" className="btn-danger" onClick={() => setConfirmingDelete(true)}>
                Delete {noun}
              </button>
              <button type="button" className="btn-small" onClick={onClose}>Cancel</button>
              <button type="submit" className="btn-primary modal-submit" disabled={saving}>
                {saving ? "Saving..." : "Save"}
              </button>
            </div>
          </form>
        </div>
      </div>

      {confirmingDelete && (
        <DeleteChannelDialog
          channel={channel}
          serverId={serverId}
          onCancel={() => setConfirmingDelete(false)}
          onDeleted={onClose}
        />
      )}
    </>
  );
}
