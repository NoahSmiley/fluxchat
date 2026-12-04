import { create } from "zustand";

/** The call view's tabs. */
export type CallTab = "voice" | "streams" | "music" | "sounds";

/**
 * A tab the call view should switch to, asked from outside it (double-clicking a room card in
 * the sidebar opens the room on its Voice tab). The view takes the request and clears it.
 */
export const useCallTabRequest = create<{ tab: CallTab | null }>(() => ({ tab: null }));

export function requestCallTab(tab: CallTab) {
  useCallTabRequest.setState({ tab });
}
