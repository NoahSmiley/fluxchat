import { useId, useRef, useState, type FormEvent } from "react";
import { Folder, MessageSquareText } from "lucide-react";
import type { Channel } from "@/types/shared.js";
import * as api from "@/lib/api/index.js";
import { useChatStore } from "@/stores/chat/index.js";
import { Button, Dialog, Input, SegmentedControl } from "@/components/ui/index.js";
import { toChannelName } from "./ChannelSettingsModal.js";
import { DialogError, DialogField } from "./DialogField.js";

const MAX_CATEGORY_DEPTH = 3;

/** How many categories enclose a channel created under `parentId`. */
function depthUnder(channels: Channel[], parentId: string | undefined): number {
  let depth = 0;
  for (let id = parentId; id; id = channels.find((c) => c.id === id)?.parentId ?? undefined) depth++;
  return depth;
}

type NewChannelType = "text" | "category";

export function CreateChannelModal({ serverId, parentId, onClose }: {
  serverId: string;
  parentId?: string;
  onClose: () => void;
}) {
  const canCreateCategory = useChatStore((s) => depthUnder(s.channels, parentId) < MAX_CATEGORY_DEPTH);
  const [name, setName] = useState("");
  const [type, setType] = useState<NewChannelType>("text");
  const [error, setError] = useState("");
  const [creating, setCreating] = useState(false);
  const formId = useId();
  const nameRef = useRef<HTMLInputElement>(null);
  const noun = type === "category" ? "category" : "channel";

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
    <Dialog
      open
      onClose={onClose}
      size="sm"
      initialFocus={nameRef}
      title={`Create ${noun}`}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button type="submit" form={formId} variant="primary" disabled={!name.trim()} loading={creating}>
            Create {noun}
          </Button>
        </>
      }
    >
      <form id={formId} className="dialog-form" onSubmit={create}>
        {canCreateCategory && (
          <SegmentedControl
            aria-label="Type"
            fullWidth
            value={type}
            onChange={setType}
            options={[
              { value: "text", label: "Text channel", icon: <MessageSquareText /> },
              { value: "category", label: "Category", icon: <Folder /> },
            ]}
          />
        )}
        <DialogField label="Name" hint="Lowercase, with dashes for spaces.">
          <Input
            ref={nameRef}
            value={name}
            onChange={(e) => setName(toChannelName(e.target.value))}
            placeholder={type === "category" ? "category-name" : "new-channel"}
            icon={type === "category" ? <Folder /> : <MessageSquareText />}
            spellCheck={false}
          />
        </DialogField>
        {error && <DialogError>{error}</DialogError>}
      </form>
    </Dialog>
  );
}
