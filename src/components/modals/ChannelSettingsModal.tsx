import { useId, useRef, useState, type FormEvent } from "react";
import { Folder, MessageSquareText } from "lucide-react";
import type { Channel } from "@/types/shared.js";
import * as api from "@/lib/api/index.js";
import { useChatStore } from "@/stores/chat/index.js";
import { Button, Dialog, Input } from "@/components/ui/index.js";
import { DialogError, DialogField } from "./DialogField.js";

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
  const formId = useId();
  const isCategory = channel.type === "category";
  const noun = isCategory ? "category" : "channel";
  const matches = confirmText.toLowerCase() === channel.name.toLowerCase();

  async function remove(e?: FormEvent) {
    e?.preventDefault();
    if (!matches || deleting) return;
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
    <Dialog
      open
      onClose={onCancel}
      size="sm"
      title={`Delete ${noun}`}
      footer={
        <>
          <Button variant="ghost" onClick={onCancel}>Cancel</Button>
          <Button type="submit" form={formId} variant="danger" disabled={!matches} loading={deleting}>
            Delete {noun}
          </Button>
        </>
      }
    >
      <form id={formId} className="dialog-form" onSubmit={remove}>
        <p className="dialog-text">
          <strong className="dialog-name">{channel.name}</strong>{" "}
          {isCategory
            ? "will be deleted, with every channel inside it and all of their messages."
            : "will be deleted, with all of its messages."}{" "}
          This can't be undone.
        </p>
        <DialogField label={isCategory ? "Category name" : "Channel name"}>
          <Input
            value={confirmText}
            onChange={(e) => setConfirmText(e.target.value)}
            placeholder="Type the name"
            invalid={confirmText.length > 0 && !matches && !channel.name.toLowerCase().startsWith(confirmText.toLowerCase())}
            spellCheck={false}
            autoComplete="off"
          />
        </DialogField>
        {error && <DialogError>{error}</DialogError>}
      </form>
    </Dialog>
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
  const formId = useId();
  const nameRef = useRef<HTMLInputElement>(null);
  const isCategory = channel.type === "category";
  const noun = isCategory ? "category" : "channel";
  // Save does something only once the name has changed (to something).
  const changed = name.trim() !== "" && name.trim() !== channel.name;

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
      <Dialog
        open
        onClose={onClose}
        initialFocus={nameRef}
        title={isCategory ? "Category settings" : "Channel settings"}
        footer={
          <>
            <Button variant="ghost" onClick={onClose}>Cancel</Button>
            <Button type="submit" form={formId} variant="primary" disabled={!changed} loading={saving}>Save</Button>
          </>
        }
      >
        <form id={formId} className="dialog-form" onSubmit={save}>
          <DialogField label="Name">
            <Input
              ref={nameRef}
              value={name}
              onChange={(e) => setName(toChannelName(e.target.value))}
              icon={isCategory ? <Folder /> : <MessageSquareText />}
              spellCheck={false}
            />
          </DialogField>
          {error && <DialogError>{error}</DialogError>}
        </form>
        <div className="dialog-row">
          <div className="dialog-row-text">
            <span className="dialog-row-label">Delete {noun}</span>
            <span className="dialog-row-desc">
              {isCategory ? "Removes it, the channels inside it and their messages." : "Removes it and all of its messages."}
            </span>
          </div>
          <Button size="sm" onClick={() => setConfirmingDelete(true)}>Delete</Button>
        </div>
      </Dialog>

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
