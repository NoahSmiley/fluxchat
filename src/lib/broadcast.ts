import type { Message } from "@/types/shared.js";
import { isTauri } from "./tauri.js";

/** Main window → pop-outs. */
export interface ChatStateMessage {
  type: "chat-state";
  messages: Message[];
  activeChannelId: string | null;
  channelName: string | null;
}

export interface VoiceStateMessage {
  type: "voice-state";
  connectedChannelId: string | null;
  /** The member sharing. */
  screenSharerParticipantId: string | null;
  /** Who publishes it in the screen room: the member, or `<userId>-stream` (docs/STREAMING.md). */
  screenSharerIdentity: string | null;
  screenSharerUsername: string | null;
}

/** The screen room's frame keys (docs/E2EE.md), so a pop-out can decrypt the stream it shows. */
export interface ScreenKeysMessage {
  type: "screen-keys";
  /** The latest key per sender: LiveKit identity, key index, base64 key bytes. */
  keys: { identity: string; index: number; key: string }[];
}

export type StateMessage = ChatStateMessage | VoiceStateMessage | ScreenKeysMessage;

/** Pop-outs → main window. */
type CommandMessage =
  | { type: "send-message"; content: string }
  | { type: "request-state" };

/**
 * Pop-outs are separate webviews. Tauri events reach across them; BroadcastChannel covers the
 * browser (dev server and web builds). Every message goes out on both and both are listened to.
 */
interface Route {
  tauriEvent: string;
  channel: string;
}

const STATE: Route = { tauriEvent: "flux-state", channel: "flux-state" };
const COMMANDS: Route = { tauriEvent: "flux-command", channel: "flux-commands" };

type TauriEvents = typeof import("@tauri-apps/api/event");

const tauriEvents: Promise<TauriEvents | null> = isTauri
  ? import("@tauri-apps/api/event").catch(() => null)
  : Promise.resolve(null);
let tauri: TauriEvents | null = null;
void tauriEvents.then((events) => { tauri = events; });

function publish(route: Route, message: StateMessage | CommandMessage) {
  tauri?.emit(route.tauriEvent, message).catch(() => {});
  try {
    const channel = new BroadcastChannel(route.channel);
    channel.postMessage(message);
    channel.close();
  } catch { /* no BroadcastChannel in this runtime */ }
}

function subscribe<T>(route: Route, callback: (message: T) => void): () => void {
  let closed = false;
  let unlisten: (() => void) | null = null;
  let channel: BroadcastChannel | null = null;
  try {
    channel = new BroadcastChannel(route.channel);
    channel.onmessage = (event: MessageEvent<T>) => callback(event.data);
  } catch { /* no BroadcastChannel in this runtime */ }

  void tauriEvents.then(async (events) => {
    if (!events || closed) return;
    const stop = await events.listen<T>(route.tauriEvent, (event) => callback(event.payload));
    // Unsubscribed while the listener was being registered.
    if (closed) stop();
    else unlisten = stop;
  });

  return () => {
    closed = true;
    channel?.close();
    unlisten?.();
  };
}

export const broadcastState = (message: StateMessage) => publish(STATE, message);
export const onStateUpdate = (callback: (message: StateMessage) => void) => subscribe(STATE, callback);
export const sendCommand = (command: CommandMessage) => publish(COMMANDS, command);
export const onCommand = (callback: (command: CommandMessage) => void) => subscribe(COMMANDS, callback);

export function getPopoutType(): "chat" | "screenshare" | null {
  const type = new URLSearchParams(window.location.search).get("popout");
  return type === "chat" || type === "screenshare" ? type : null;
}

export function isPopout(): boolean {
  return getPopoutType() !== null;
}
