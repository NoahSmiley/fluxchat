import type { Message } from "@/types/shared.js";
import { gateway } from "@/lib/ws.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "./store.js";
import { answered, expectRefusal, notify } from "./notice.js";

/**
 * Forwarding, as Discord does it: the server makes the forward, a new message of yours holding a
 * snapshot of the original, and sends it to the destination's channel like any message. A note goes
 * right after it, as a message of its own.
 */

const REQUEST = "forward";

/** Forwards `message` into the text channel `channelId`. False while the gateway is down. */
export function forwardMessage(message: Message, channelId: string, note: string): boolean {
  if (!gateway.send({ type: "forward_message", messageId: message.id, channelId })) return false;
  expectRefusal(REQUEST);
  if (note.trim()) gateway.send({ type: "send_message", channelId, content: note });
  return true;
}

// Your forward arriving answers the request (an error after it isn't its refusal); landing in a
// channel other than the open one, it says where it went.
gateway.on((event) => {
  if (event.type !== "message" || !event.message.forward || event.message.senderId !== useAuthStore.getState().user?.id) return;
  answered(REQUEST);
  const { activeChannelId, channels } = useChatStore.getState();
  const channel = channels.find((c) => c.id === event.message.channelId);
  if (channel && channel.id !== activeChannelId) notify(`Forwarded to ${channel.name}.`);
});
