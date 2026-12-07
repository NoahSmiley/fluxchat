import { create } from "zustand";
import type { Message, WSServerEventOf } from "@/types/shared.js";
import * as api from "@/lib/api/index.js";
import { gateway } from "@/lib/ws.js";
import { dbg } from "@/lib/debug.js";
import type { ChatState } from "./types.js";
import { reuseMessages } from "./reuse.js";
import { updateSnapshotMessages, useChatStore } from "./store.js";
import { answered, expectRefusal } from "./notice.js";

/**
 * Pinned messages. Admins pin and unpin over the gateway and everyone in the channel hears of it
 * (`message_pin`); the channel header's list (components/chat/pins) asks for a channel's pins when
 * it opens and follows the channel while it is open.
 */

interface PinsState {
  /** The channel the list is for, and whether it is open. */
  channelId: string | null;
  open: boolean;
  /** Its pinned messages, the latest pin first; null until they come (or again when out of date). */
  pins: Message[] | null;
  /** They couldn't be loaded, and none are shown. */
  failed: boolean;
}

export const usePinsStore = create<PinsState>(() => ({ channelId: null, open: false, pins: null, failed: false }));

let requests = 0;

/** Asks for the channel's pins. A list already shown stays until the answer comes. */
async function loadPins(channelId: string) {
  const { getState: get, setState: set } = usePinsStore;
  const request = ++requests;
  set(get().channelId === channelId ? { failed: false } : { channelId, pins: null, failed: false });
  try {
    const pins = await api.getPins(channelId);
    if (request !== requests) return;
    set((s) => ({ pins: reuseMessages(pins, s.pins ?? []) }));
  } catch (e) {
    dbg("chat", `Failed to load the pins of ${channelId}`, e);
    if (request === requests) set((s) => ({ failed: s.pins === null }));
  }
}

/** Whether you may pin in the open server: its owner and admins may. */
export function mayPin(s: ChatState): boolean {
  const role = s.servers.find((sv) => sv.id === s.activeServerId)?.role;
  return role === "owner" || role === "admin";
}

/** Opens the channel's list of pins (null: closes it). */
export function showPins(channelId: string | null) {
  usePinsStore.setState({ open: channelId !== null });
  if (channelId) void loadPins(channelId);
}

/** Pins or unpins a message. Only admins may (the server checks); its refusal shows as a notice. */
export function setPinned(messageId: string, pinned: boolean) {
  if (gateway.send({ type: pinned ? "pin_message" : "unpin_message", messageId })) expectRefusal(messageId);
}

/** `messages` with `messageId` changed by `change`, or the very same list if it isn't there. */
function updated(messages: Message[], messageId: string, change: (m: Message) => Message): Message[] {
  return messages.some((m) => m.id === messageId) ? messages.map((m) => (m.id === messageId ? change(m) : m)) : messages;
}

/** A pin or unpin: the message says so wherever it is listed, and the channel's list follows. */
export function handleMessagePin({ messageId, channelId, pinnedAt, pinnedBy }: WSServerEventOf<"message_pin">) {
  answered(messageId);
  const change = ({ pinnedAt: _at, pinnedBy: _by, ...message }: Message): Message => (
    pinnedAt && pinnedBy ? { ...message, pinnedAt, pinnedBy } : message
  );
  useChatStore.setState((s) => {
    const messages = updated(s.messages, messageId, change);
    const searchResults = s.searchResults && updated(s.searchResults, messageId, change);
    return messages === s.messages && searchResults === s.searchResults ? s : { messages, searchResults };
  });
  updateSnapshotMessages((messages) => updated(messages, messageId, change));

  const { channelId: listed, open, pins } = usePinsStore.getState();
  if (listed !== channelId) return;
  // A new pin comes with its message, attachments and all: the list asks again (or will, when it opens).
  if (pinnedAt) {
    if (open) void loadPins(channelId);
    else usePinsStore.setState({ pins: null });
  } else if (pins) {
    usePinsStore.setState({ pins: pins.filter((m) => m.id !== messageId) });
  }
}

// The channel's edits and deletions reach its list of pins too (events.ts updates the channel).
gateway.on((event) => {
  if (event.type !== "message_edit" && event.type !== "message_delete") return;
  const { pins } = usePinsStore.getState();
  if (!pins?.some((m) => m.id === event.messageId)) return;
  usePinsStore.setState({
    pins: event.type === "message_delete"
      ? pins.filter((m) => m.id !== event.messageId)
      : updated(pins, event.messageId, (m) => ({ ...m, content: event.content, editedAt: event.editedAt })),
  });
});
