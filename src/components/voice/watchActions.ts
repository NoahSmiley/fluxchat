/**
 * Watching a stream, as the user does it (docs/DESIGN.md, "Watching"): Watch from the Voice tab,
 * the stream toast, the sidebar's screen mark or the Streams tab; Stop watching; moving the stream
 * to its own window and back. What is watched lives in the voice store (`watchedScreenShare`), and
 * only it is received (stores/voice/subscriptions.ts).
 */
import { useChatStore } from "@/stores/chat/index.js";
import { useDMStore } from "@/stores/dm/index.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { requestCallTab, type CallTab } from "@/stores/voice/call-tab.js";

/** The pop-out window's label (src-tauri/src/popout.rs). */
const POPOUT = "popout-screenshare";

/** Opens the call we're in on `tab`, from wherever the window is (another channel, direct messages). */
export async function openCall(tab: CallTab): Promise<void> {
  const { connectedChannelId } = useVoiceStore.getState();
  if (!connectedChannelId) return;
  requestCallTab(tab);
  if (useDMStore.getState().showingDMs) useDMStore.setState({ showingDMs: false, activeDMChannelId: null, dmMessages: [] });
  const chat = useChatStore.getState();
  const serverId = chat.channels.find((c) => c.id === connectedChannelId)?.serverId;
  if (serverId && chat.activeServerId !== serverId) await chat.selectServer(serverId);
  await useChatStore.getState().selectChannel(connectedChannelId);
}

/** Watch: `participantId`'s stream starts playing on the Streams tab (watching another ends). */
export function watchStream(participantId: string): void {
  const voice = useVoiceStore.getState();
  if (!voice.screenSharers.some((s) => s.participantId === participantId)) return;
  voice.watchScreenShare(participantId);
  void openCall("streams");
}

/** Stop watching, from wherever the stream shows (closing its own window with it). */
export function stopWatching(): void {
  const { streamPoppedOut, stopWatchingScreenShare } = useVoiceStore.getState();
  stopWatchingScreenShare();
  if (streamPoppedOut) void closePopout();
}

/** Moves the watched stream to its own window, titled after whose screen it is. */
export async function popOutStream(username: string): Promise<void> {
  useVoiceStore.getState().setStreamPoppedOut(true);
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("open_popout_window", { windowType: "screenshare" });
    const { Window } = await import("@tauri-apps/api/window");
    await (await Window.getByLabel(POPOUT))?.setTitle(`${username}'s screen`);
  } catch {
    // No desktop window here (tests), or it couldn't open: the stream stays in this window.
    useVoiceStore.getState().setStreamPoppedOut(false);
  }
}

/** Brings the watched stream back from its own window, still watched. */
export function bringBackStream(): void {
  useVoiceStore.getState().setStreamPoppedOut(false);
  void closePopout();
}

async function closePopout() {
  try {
    const { Window } = await import("@tauri-apps/api/window");
    await (await Window.getByLabel(POPOUT))?.close();
  } catch {
    // Already gone.
  }
}

/**
 * In the main window: the pop-out closed with its own close button stops watching. A pop-out this
 * window closes (Bring back, Stop watching) or that closes itself once the stream has ended finds
 * nothing popped out by then, so it changes nothing. Returns the function that stops following.
 */
export function followPopout(): () => void {
  let stopped = false;
  let unlisten: (() => void) | null = null;
  import("@tauri-apps/api/event")
    .then(({ listen }) => listen("tauri://destroyed", () => {
      const { streamPoppedOut, watchedScreenShare, stopWatchingScreenShare } = useVoiceStore.getState();
      if (streamPoppedOut && watchedScreenShare) stopWatchingScreenShare();
    }, { target: { kind: "Window", label: POPOUT } }))
    .then((stop) => {
      if (stopped) stop();
      else unlisten = stop;
    })
    .catch(() => {});
  return () => {
    stopped = true;
    unlisten?.();
  };
}
