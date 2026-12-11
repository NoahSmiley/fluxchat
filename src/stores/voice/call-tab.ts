import { create } from "zustand";

/** The call view's tabs. */
export type CallTab = "voice" | "streams" | "music" | "sounds";

interface CallTabs {
  /**
   * A tab the call view should switch to, asked from outside it (clicking a room card in the
   * sidebar opens the room on its Voice tab; Watch opens Streams). The view takes the request and
   * clears it, or opens on it.
   */
  tab: CallTab | null;
  /**
   * The tab the call view shows now, null while it isn't open (another channel, direct messages):
   * the floating player and the stream toasts follow it.
   */
  shown: CallTab | null;
}

export const useCallTabRequest = create<CallTabs>(() => ({ tab: null, shown: null }));

export function requestCallTab(tab: CallTab) {
  useCallTabRequest.setState({ tab });
}

/** Takes the tab asked for, if any (the call view opening on it). */
export function takeRequestedTab(): CallTab | null {
  const { tab } = useCallTabRequest.getState();
  if (tab) useCallTabRequest.setState({ tab: null });
  return tab;
}
