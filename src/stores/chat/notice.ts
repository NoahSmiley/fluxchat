import { create } from "zustand";
import { gateway } from "@/lib/ws.js";

/** How long a notice shows. */
const NOTICE_MS = 4_000;
/** How long after a request its refusal is still shown as its answer. */
const ANSWER_MS = 5_000;

interface ChatNoticeState {
  /** A line the chat view shows for a moment: a jump that found nothing, a refused request. */
  notice: { text: string; id: number } | null;
}

export const useChatNotice = create<ChatNoticeState>(() => ({ notice: null }));

let ids = 0;
let timer: ReturnType<typeof setTimeout> | undefined;

/** Shows `text` over the bottom of the messages for a few seconds. */
export function notify(text: string) {
  const id = ++ids;
  useChatNotice.setState({ notice: { text, id } });
  clearTimeout(timer);
  timer = setTimeout(() => {
    if (useChatNotice.getState().notice?.id === id) useChatNotice.setState({ notice: null });
  }, NOTICE_MS);
}

/**
 * The gateway answers a refused request with a bare `error` event, which the app otherwise only
 * logs. After a request the user should hear a refusal of (pinning, say), the next error shows,
 * unless the request's own answer (`key`, see `answered`) has come first.
 */
let awaiting: { key: string; until: number } | null = null;

export function expectRefusal(key: string) {
  awaiting = { key, until: Date.now() + ANSWER_MS };
}

/** The request `key` went through: an error after it isn't its answer. */
export function answered(key: string) {
  if (awaiting?.key === key) awaiting = null;
}

gateway.on((event) => {
  if (event.type !== "error" || !awaiting || Date.now() > awaiting.until) return;
  awaiting = null;
  notify(event.message);
});
