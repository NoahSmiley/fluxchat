import { useMemo, useRef, useState, type KeyboardEvent } from "react";
import { create } from "zustand";
import { Hash, Search } from "lucide-react";
import type { Channel, Message } from "@/types/shared.js";
import { buildTree, type TreeNode } from "@/lib/channel-tree.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { forwardMessage } from "@/stores/chat/forward.js";
import { Avatar, Button, Dialog, Input } from "@/components/ui/index.js";
import { MessageAttachments } from "../MessageAttachments.js";
import { snippetOf } from "../renderMessage.js";
import { formatShortDateTime } from "../time.js";
import "./forward.css";

/** The message the Forward dialog is open for. */
const useForwardTarget = create<{ message: Message | null }>(() => ({ message: null }));

/** Opens the Forward dialog for a channel message. */
export function openForward(message: Message) {
  useForwardTarget.setState({ message });
}

const close = () => useForwardTarget.setState({ message: null });

interface Destination {
  channel: Channel;
  /** Its category's name, if it has one. */
  category: string | null;
}

/**
 * Where a message can go: the server's text channels, in the sidebar's order. Only channels: a
 * forward into a direct message must be sealed by the sender's app (the server can't write into a
 * DM), and one out of a DM would hand the server the decrypted text, so those need the DM store's
 * own path (todo.md).
 */
function destinationsOf(channels: Channel[]): Destination[] {
  const out: Destination[] = [];
  const walk = (nodes: TreeNode[], category: string | null) => {
    for (const { channel, children } of nodes) {
      if (channel.type === "category") walk(children, channel.name);
      else if (channel.type === "text") out.push({ channel, category });
    }
  };
  walk(buildTree(channels), null);
  return out;
}

/**
 * Forward message: the server's text channels with a filter, one destination, a preview of what is
 * forwarded and a note that goes after it. Forward sends; Cancel, Esc or the scrim close.
 */
export function ForwardDialog() {
  const message = useForwardTarget((s) => s.message);
  const channels = useChatStore((s) => s.channels);
  const [filter, setFilter] = useState("");
  const [destination, setDestination] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [offline, setOffline] = useState(false);
  const noteRef = useRef<HTMLInputElement>(null);
  // Each message the dialog opens for starts afresh; while it closes, it keeps showing the last.
  const [shown, setShown] = useState<Message | null>(null);
  if (message && message !== shown) {
    setShown(message);
    setFilter("");
    setDestination(null);
    setNote("");
    setOffline(false);
  }

  const all = useMemo(() => destinationsOf(channels), [channels]);
  const matching = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    if (!needle) return all;
    return all.filter(({ channel, category }) => channel.name.includes(needle) || !!category?.toLowerCase().includes(needle));
  }, [all, filter]);

  const forward = () => {
    if (!message || !destination) return;
    if (!forwardMessage(message, destination, note)) {
      setOffline(true);
      return;
    }
    close();
  };

  return (
    <Dialog
      open={!!message}
      onClose={close}
      title="Forward message"
      footer={(
        <>
          {offline && <span className="fwd-offline" role="alert">Not connected. Try again in a moment.</span>}
          <Button variant="ghost" onClick={close}>Cancel</Button>
          <Button variant="primary" disabled={!destination} onClick={forward}>Forward</Button>
        </>
      )}
    >
      <div className="fwd-body">
        <Input
          icon={<Search />}
          placeholder="Search channels"
          aria-label="Search channels"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          onKeyDown={(e: KeyboardEvent<HTMLInputElement>) => {
            // Enter takes the first match and moves on to the note.
            if (e.key !== "Enter" || matching.length === 0) return;
            e.preventDefault();
            setDestination(matching[0].channel.id);
            noteRef.current?.focus();
          }}
        />
        <Destinations destinations={matching} chosen={destination} onChoose={setDestination} />
        {shown && <Preview message={shown} />}
        <Input
          ref={noteRef}
          placeholder="Add a message"
          aria-label="Add a message"
          value={note}
          maxLength={4000}
          onChange={(e) => setNote(e.target.value)}
          onKeyDown={(e: KeyboardEvent<HTMLInputElement>) => {
            if (e.key !== "Enter") return;
            e.preventDefault();
            forward();
          }}
        />
      </div>
    </Dialog>
  );
}

/** One choice among the channels: a radio group, so the arrow keys move through it. */
function Destinations({ destinations, chosen, onChoose }: {
  destinations: Destination[];
  chosen: string | null;
  onChoose: (channelId: string) => void;
}) {
  return (
    <div className="fwd-destinations" role="radiogroup" aria-label="Forward to">
      {destinations.length === 0 && <p className="fwd-none">No channels match.</p>}
      {destinations.map(({ channel, category }) => (
        <label key={channel.id} className="fwd-destination" data-checked={channel.id === chosen || undefined}>
          <Hash className="fwd-destination-icon" aria-hidden="true" />
          <span className="fwd-destination-name">{channel.name}</span>
          {category && <span className="fwd-destination-category">{category}</span>}
          <input
            type="radio"
            name="forward-destination"
            className="fwd-destination-radio"
            value={channel.id}
            checked={channel.id === chosen}
            onChange={() => onChoose(channel.id)}
          />
        </label>
      ))}
    </div>
  );
}

/** What is forwarded, framed as it will show: a forward forwards its original. */
function Preview({ message }: { message: Message }) {
  const members = useChatStore((s) => s.members);
  const self = useAuthStore((s) => s.user);
  const original = message.forward;
  const authorId = original?.authorId ?? message.senderId;
  const author = members.find((m) => m.userId === authorId);
  const name = author?.username ?? (authorId === self?.id ? self.username : "Someone");
  const createdAt = original?.createdAt ?? message.createdAt;
  const text = original ? original.content : message.content;
  const attachments = original ? original.attachments : message.attachments;
  return (
    <div className="fwd-preview" role="group" aria-label="Message to forward">
      <div className="fwd-preview-header">
        <Avatar name={name} src={author?.image} size={20} decorative />
        <span className="fwd-preview-author">{name}</span>
        <time className="fwd-preview-time" dateTime={createdAt}>{formatShortDateTime(createdAt)}</time>
      </div>
      {text.trim() && <p className="fwd-preview-text">{snippetOf(text, 400)}</p>}
      {!!attachments?.length && <MessageAttachments attachments={attachments} compact />}
    </div>
  );
}
