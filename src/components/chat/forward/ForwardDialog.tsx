import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { create } from "zustand";
import { Hash, Search } from "lucide-react";
import type { Attachment, Channel, DMChannel, DMMessage, Message } from "@/types/shared.js";
import * as api from "@/lib/api/index.js";
import { buildTree, type TreeNode } from "@/lib/channel-tree.js";
import { useAuthStore } from "@/stores/auth.js";
import { displayName } from "@/lib/names.js";
import { useChatStore } from "@/stores/chat/index.js";
import { forwardDmToChannel, forwardMessage, forwardToDm } from "@/stores/chat/forward.js";
import { isNotes, useDMStore } from "@/stores/dm/index.js";
import { Avatar, Button, Dialog, Input, SlideSwap, sideInOrder } from "@/components/ui/index.js";
import { MessageAttachments } from "../MessageAttachments.js";
import { snippetOf } from "../renderMessage.js";
import { formatShortDateTime } from "../time.js";
import { forwardText, parseForwardText } from "./forwardText.js";
import "./forward.css";

/** What the dialog forwards: a channel message, or a direct message with the text this app read. */
type ForwardSource =
  | { kind: "channel"; message: Message }
  | { kind: "dm"; message: DMMessage; text: string };

const useForwardTarget = create<{ source: ForwardSource | null }>(() => ({ source: null }));

/** Opens the Forward dialog for a channel message. */
export function openForward(message: Message) {
  useForwardTarget.setState({ source: { kind: "channel", message } });
}

/** Opens the Forward dialog for a direct message, given its decrypted text. */
export function openForwardFromDm(message: DMMessage, text: string) {
  useForwardTarget.setState({ source: { kind: "dm", message, text } });
}

const close = () => useForwardTarget.setState({ source: null });

type Destination =
  | { kind: "channel"; id: string; name: string; category: string | null }
  /** `you`: your notes to yourself, marked as the sidebar marks them. */
  | { kind: "dm"; id: string; name: string; image: string | null; you?: boolean };

const keyOf = (d: Destination) => `${d.kind}:${d.id}`;

/** A server's text channels in the sidebar's order, each with its category's name. */
function channelsOf(channels: Channel[]): Destination[] {
  const out: Destination[] = [];
  const walk = (nodes: TreeNode[], category: string | null) => {
    for (const { channel, children } of nodes) {
      if (channel.type === "category") walk(children, channel.name);
      else if (channel.type === "text") out.push({ kind: "channel", id: channel.id, name: channel.name, category });
    }
  };
  walk(buildTree(channels), null);
  return out;
}

/** What is forwarded, by name, as the preview shows it and a forward into a DM or out of one says it. */
interface Original {
  /** As the preview shows them: a channel's author by their nickname there. */
  authorName: string;
  /** A channel's author's username, which a forward into a direct message names (DMs keep usernames). */
  authorUsername?: string;
  authorImage: string | null;
  /** The channel it was written in; absent for a direct message. */
  place?: string;
  createdAt: string;
  content: string;
  attachments?: Attachment[];
}

/** A forward forwards its original; a DM that is a forward's text form, the original it names. */
function useOriginal(source: ForwardSource | null): Original | null {
  const { members, channels } = useChatStore.getState();
  const self = useAuthStore((s) => s.user);
  const dmChannels = useDMStore((s) => s.dmChannels);
  if (!source) return null;
  const member = (id: string) => members.find((m) => m.userId === id);
  // A channel's message names its author as the server does (their nickname there).
  const nameOf = (id: string) => {
    const found = member(id);
    return found ? displayName(found) : id === self?.id ? self.username : "Someone";
  };
  const channelName = (id: string) => channels.find((c) => c.id === id)?.name ?? "unknown";
  if (source.kind === "dm") {
    const told = parseForwardText(source.text);
    if (told) return { ...told, authorImage: null };
    const other = dmChannels.find((d) => d.id === source.message.dmChannelId)?.otherUser;
    const own = source.message.senderId === self?.id;
    return {
      authorName: own ? self!.username : other?.username ?? "Someone",
      authorImage: own ? self?.image ?? null : other?.image ?? null,
      createdAt: source.message.createdAt,
      content: source.text,
    };
  }
  const { message } = source;
  const forward = message.forward;
  if (forward?.told) {
    return { authorName: forward.told.authorName, authorImage: null, place: forward.told.place, createdAt: forward.createdAt, content: forward.content };
  }
  const authorId = forward?.authorId ?? message.senderId;
  return {
    authorName: nameOf(authorId),
    authorUsername: member(authorId)?.username,
    authorImage: member(authorId)?.image ?? null,
    place: channelName(forward?.channelId ?? message.channelId),
    createdAt: forward?.createdAt ?? message.createdAt,
    content: forward?.content ?? message.content,
    attachments: forward ? forward.attachments : message.attachments,
  };
}

/**
 * Where it can go: text channels and your direct messages. A channel message goes to its own
 * server's channels (the server allows no other); a DM, to the channels of every server you're in.
 */
function useDestinations(source: ForwardSource | null): Destination[] {
  const { channels, servers } = useChatStore.getState();
  const dmChannels = useDMStore((s) => s.dmChannels);
  const selfId = useAuthStore((s) => s.user?.id);
  const [fetched, setFetched] = useState<Channel[]>([]);
  const away = source?.kind === "dm" && channels.length === 0;
  useEffect(() => {
    if (!source) return;
    if (useDMStore.getState().dmChannels.length === 0) void useDMStore.getState().loadDMChannels();
    if (!away) return;
    let current = true;
    Promise.all(servers.map((s) => api.getChannels(s.id).catch(() => [])))
      .then((lists) => current && setFetched(lists.flat()))
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [source, away, servers]);
  return useMemo(() => [
    ...channelsOf(away ? fetched : channels),
    ...dmChannels.map((d: DMChannel): Destination => ({
      kind: "dm", id: d.id, name: d.otherUser.username, image: d.otherUser.image, ...(isNotes(d, selfId) && { you: true }),
    })),
  ], [away, fetched, channels, dmChannels, selfId]);
}

/**
 * Forward message: text channels and direct messages with a filter, one destination, a preview of
 * what goes and a note sent after it. A direct message going into a channel is confirmed first (it
 * leaves end-to-end encryption); files don't go into DMs, which carry text only.
 */
export function ForwardDialog() {
  const source = useForwardTarget((s) => s.source);
  const [filter, setFilter] = useState("");
  const [chosen, setChosen] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [sending, setSending] = useState(false);
  const noteRef = useRef<HTMLInputElement>(null);
  // Each message the dialog opens for starts afresh; while it closes, it keeps showing the last.
  const [shown, setShown] = useState<ForwardSource | null>(null);
  if (source && source !== shown) {
    setShown(source);
    setFilter("");
    setChosen(null);
    setNote("");
    setProblem(null);
    setConfirming(false);
  }

  const original = useOriginal(shown);
  const all = useDestinations(source);
  const textless = !original?.content.trim();
  const matching = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    return all.filter((d) => !needle || d.name.toLowerCase().includes(needle) || (d.kind === "channel" && !!d.category?.toLowerCase().includes(needle)));
  }, [all, filter]);
  const destination = all.find((d) => keyOf(d) === chosen) ?? null;
  const filesStay = destination?.kind === "dm" && !!original?.attachments?.length;

  const forward = async () => {
    if (!shown || !original || !destination || sending) return;
    setProblem(null);
    if (destination.kind === "dm") {
      setSending(true);
      const error = await forwardToDm(forwardText({ ...original, authorName: original.authorUsername ?? original.authorName }), destination.id, note);
      setSending(false);
      if (error) setProblem(error);
      else close();
      return;
    }
    // Out of end-to-end encryption: asked first.
    if (shown.kind === "dm" && !confirming) {
      setConfirming(true);
      return;
    }
    const sent = shown.kind === "channel"
      ? forwardMessage(shown.message, destination.id, note, destination.name)
      : forwardDmToChannel(shown.message.id, {
        authorName: original.authorName, ...(original.place && { place: original.place }),
        content: original.content, createdAt: original.createdAt,
      }, destination.id, note, destination.name);
    if (sent) close();
    else setProblem("Not connected. Try again in a moment.");
  };

  return (
    <Dialog
      open={!!source}
      onClose={close}
      title="Forward message"
      footer={(
        <>
          {problem && <span className="fwd-problem" role="alert">{problem}</span>}
          <Button variant="ghost" onClick={confirming ? () => setConfirming(false) : close}>{confirming ? "Back" : "Cancel"}</Button>
          <Button variant="primary" disabled={!destination} loading={sending} onClick={() => void forward()}>Forward</Button>
        </>
      )}
    >
      <div className="fwd-body">
        {/* The warning is a step on (it comes in from the right); Back slides back. */}
        <SlideSwap swapKey={confirming && destination ? "confirm" : "choose"} from={sideInOrder(["choose", "confirm"], "x")} className="fwd-step">
        {confirming && destination ? (
          <p className="fwd-confirm">
            This message is end-to-end encrypted. If you forward it to {destination.name}, the server and everyone in{" "}
            {destination.name} can read it.
          </p>
        ) : (
          <>
            <Input
              icon={<Search />}
              placeholder="Search"
              aria-label="Search channels and people"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              onKeyDown={(e: KeyboardEvent<HTMLInputElement>) => {
                // Enter takes the first match and moves on to the note.
                const first = matching.find((d) => d.kind === "channel" || !textless);
                if (e.key !== "Enter" || !first) return;
                e.preventDefault();
                setChosen(keyOf(first));
                noteRef.current?.focus();
              }}
            />
            <Destinations destinations={matching} chosen={chosen} textless={textless} onChoose={setChosen} />
          </>
        )}
        </SlideSwap>
        {original && <Preview original={original} />}
        {filesStay && <p className="fwd-note">Direct messages carry only text, so its files aren't forwarded.</p>}
        {!confirming && (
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
              void forward();
            }}
          />
        )}
      </div>
    </Dialog>
  );
}

/** One choice among channels and people: a radio group, so the arrow keys move through it. */
function Destinations({ destinations, chosen, textless, onChoose }: {
  destinations: Destination[];
  chosen: string | null;
  /** The message has no text: direct messages, which carry only text, can't take it. */
  textless: boolean;
  onChoose: (key: string) => void;
}) {
  const channels = destinations.filter((d) => d.kind === "channel");
  const people = destinations.filter((d) => d.kind === "dm");
  const row = (d: Destination) => (
    <label key={keyOf(d)} className="fwd-destination" data-checked={keyOf(d) === chosen || undefined}>
      {d.kind === "channel"
        ? <Hash className="fwd-destination-icon" aria-hidden="true" />
        : <Avatar name={d.name} src={d.image} size={20} decorative />}
      <span className="fwd-destination-name">{d.name}</span>
      {d.kind === "channel" && d.category && <span className="fwd-destination-category">{d.category}</span>}
      {d.kind === "dm" && d.you && <span className="fwd-destination-category">You</span>}
      <input
        type="radio"
        name="forward-destination"
        className="fwd-destination-radio"
        value={keyOf(d)}
        checked={keyOf(d) === chosen}
        onChange={() => onChoose(keyOf(d))}
      />
    </label>
  );
  return (
    <div className="fwd-destinations" role="radiogroup" aria-label="Forward to">
      {destinations.length === 0 && <p className="fwd-none">Nothing matches.</p>}
      {channels.length > 0 && <div className="fwd-section type-2xs" role="presentation">Channels</div>}
      {channels.map(row)}
      {people.length > 0 && <div className="fwd-section type-2xs" role="presentation">Direct messages</div>}
      {textless && people.length > 0 ? <p className="fwd-none">Direct messages carry only text.</p> : people.map(row)}
    </div>
  );
}

/** What is forwarded, framed as it will show. */
function Preview({ original }: { original: Original }) {
  return (
    <div className="fwd-preview" role="group" aria-label="Message to forward">
      <div className="fwd-preview-header">
        <Avatar name={original.authorName} src={original.authorImage} size={20} decorative />
        <span className="fwd-preview-author">{original.authorName}</span>
        <time className="fwd-preview-time" dateTime={original.createdAt}>{formatShortDateTime(original.createdAt)}</time>
      </div>
      {original.content.trim() && <p className="fwd-preview-text">{snippetOf(original.content, 400)}</p>}
      {!!original.attachments?.length && <MessageAttachments attachments={original.attachments} compact />}
    </div>
  );
}
