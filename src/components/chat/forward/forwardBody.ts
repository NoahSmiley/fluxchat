import type { ForwardedMessage } from "@/types/shared.js";
import { renderMessageCached, type RenderContext, type RenderedMessage } from "../renderMessage.js";

const quietContexts = new WeakMap<RenderContext, RenderContext>();
const quietBodies = new WeakMap<RenderedMessage, RenderedMessage>();

/**
 * A forward's text as a list shows it: the snapshot's, not the forward's `content` (whose mentions
 * are defused), through the normal renderer, so formatting, emoji and mention pills come out as in
 * the original. But a forward mentions no one: no pill is marked as you, the row isn't a mention of
 * you, and a reply quote it began with isn't shown as this message replying. One object per
 * snapshot and context, so rows memoized on it stay put.
 */
export function forwardBody(forward: ForwardedMessage, ctx: RenderContext): RenderedMessage {
  let quiet = quietContexts.get(ctx);
  if (!quiet) {
    quiet = { ...ctx, selfUsername: undefined };
    quietContexts.set(ctx, quiet);
  }
  const body = renderMessageCached(forward, forward.content, quiet);
  let shown = quietBodies.get(body);
  if (!shown) {
    shown = { ...body, reply: null, mentionsMe: false };
    quietBodies.set(body, shown);
  }
  return shown;
}
