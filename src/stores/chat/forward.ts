import type { Message, WSClientEvent } from "@/types/shared.js";
import { gateway } from "@/lib/ws.js";
import { useAuthStore } from "@/stores/auth.js";
import { useDMStore } from "@/stores/dm/store.js";
import { useChatStore } from "./store.js";
import { answered, expectRefusal, notify } from "./notice.js";

/**
 * Forwarding, as Discord does it. Into a channel, the server makes the forward, a new message of
 * yours holding a snapshot of the original, and sends it there like any message; a note goes right
 * after it, as a message of its own. Into a direct message, this app seals the forward's text form
 * (components/chat/forward/forwardText.ts) like any DM: the server can't write into one.
 */

const REQUEST = "forward";

/** What this app read of a direct message, for a forward of it into a channel (the server can't read it). */
type DmSnapshot = NonNullable<Extract<WSClientEvent, { type: "forward_message" }>["snapshot"]>;

/** The channel the last forward went to, by name, for the notice when it lands. */
let destinationName: string | null = null;

function forwardThenNote(event: Extract<WSClientEvent, { type: "forward_message" }>, note: string, name?: string): boolean {
  if (!gateway.send(event)) return false;
  expectRefusal(REQUEST);
  destinationName = name ?? null;
  if (note.trim()) gateway.send({ type: "send_message", channelId: event.channelId, content: note });
  return true;
}

/** Forwards a channel message into the text channel `channelId` (`name`). False while the gateway is down. */
export function forwardMessage(message: Message, channelId: string, note: string, name?: string): boolean {
  return forwardThenNote({ type: "forward_message", messageId: message.id, channelId }, note, name);
}

/**
 * Forwards a direct message into the text channel `channelId`, with what this app read of it: the
 * forward is your word for it (the dialog has asked first). False while the gateway is down.
 */
export function forwardDmToChannel(messageId: string, snapshot: DmSnapshot, channelId: string, note: string, name?: string): boolean {
  return forwardThenNote({ type: "forward_message", messageId, channelId, snapshot }, note, name);
}

/**
 * Sends a forward's text form into the DM `dmChannelId`, sealed by the DM store as any DM is, and
 * the note after it. Returns the DM store's error if it couldn't send (keys, a key change).
 */
export async function forwardToDm(text: string, dmChannelId: string, note: string): Promise<string | null> {
  if (!useDMStore.getState().dmChannels.some((d) => d.id === dmChannelId)) await useDMStore.getState().loadDMChannels();
  const dms = useDMStore.getState();
  await dms.sendDM(text, dmChannelId);
  const error = useDMStore.getState().dmError;
  if (error) {
    useDMStore.getState().clearDmError();
    return error;
  }
  if (note.trim()) await dms.sendDM(note, dmChannelId);
  const other = dms.dmChannels.find((d) => d.id === dmChannelId)?.otherUser;
  const where = other?.id === useAuthStore.getState().user?.id ? "your notes" : other?.username;
  if (where && (dms.activeDMChannelId !== dmChannelId || !dms.showingDMs)) notify(`Forwarded to ${where}.`);
  return null;
}

// Your forward arriving in a channel answers the request (an error after it isn't its refusal);
// landing in a channel other than the open one, it says where it went.
gateway.on((event) => {
  if (event.type !== "message" || !event.message.forward || event.message.senderId !== useAuthStore.getState().user?.id) return;
  answered(REQUEST);
  const { activeChannelId, channels } = useChatStore.getState();
  const name = channels.find((c) => c.id === event.message.channelId)?.name ?? destinationName;
  const looking = event.message.channelId === activeChannelId && !useDMStore.getState().showingDMs;
  if (name && !looking) notify(`Forwarded to ${name}.`);
});
