import type { Message } from "@/types/shared.js";
import { isTauri } from "./tauri.js";

// The main window and its popout windows (chat, screen share) keep in sync by
// broadcasting state one way and commands the other. Tauri events reach other
// webviews; BroadcastChannel covers the browser/dev case.

export interface ChatStateMessage {
  type: "chat-state";
  messages: Message[];
  activeChannelId: string | null;
  channelName: string | null;
}

export interface VoiceStateMessage {
  type: "voice-state";
  connectedChannelId: string | null;
  watchingScreenShare: string | null;
  screenSharerParticipantId: string | null;
  screenSharerUsername: string | null;
}

export type StateMessage = ChatStateMessage | VoiceStateMessage;

type CommandMessage =
  | { type: "send-message"; content: string }
  | { type: "watch-screenshare"; participantId: string }
  | { type: "stop-watching" }
  | { type: "request-state" };

interface Topic {
  /** Same name for the Tauri event and the BroadcastChannel. */
  tauri: string;
  channel: string;
}

const STATE: Topic = { tauri: "flux-state", channel: "flux-state" };
const COMMANDS: Topic = { tauri: "flux-command", channel: "flux-commands" };

type TauriEvents = typeof import("@tauri-apps/api/event");

const tauriEvents: Promise<TauriEvents | null> = isTauri
  ? import("@tauri-apps/api/event").catch(() => null)
  : Promise.resolve(null);

// Publishing is synchronous, so keep emit handy once the module has loaded.
let tauriEmit: TauriEvents["emit"] | null = null;
tauriEvents.then((events) => { tauriEmit = events?.emit ?? null; });

function publish(topic: Topic, payload: StateMessage | CommandMessage) {
  tauriEmit?.(topic.tauri, payload).catch(() => {});
  try {
    const channel = new BroadcastChannel(topic.channel);
    channel.postMessage(payload);
    channel.close();
  } catch {
    // No BroadcastChannel in this webview; Tauri events carried it.
  }
}

function subscribe<T>(topic: Topic, callback: (payload: T) => void): () => void {
  let closeChannel: (() => void) | undefined;
  try {
    const channel = new BroadcastChannel(topic.channel);
    channel.onmessage = (e: MessageEvent<T>) => callback(e.data);
    closeChannel = () => channel.close();
  } catch {
    // No BroadcastChannel; rely on Tauri events.
  }

  let unlisten: (() => void) | undefined;
  let closed = false;
  tauriEvents.then(async (events) => {
    if (!events) return;
    const stop = await events.listen<T>(topic.tauri, (event) => callback(event.payload));
    if (closed) stop();
    else unlisten = stop;
  });

  return () => {
    closed = true;
    closeChannel?.();
    unlisten?.();
  };
}

/** Main window → popouts. */
export const broadcastState = (message: StateMessage) => publish(STATE, message);
export const onStateUpdate = (callback: (message: StateMessage) => void) => subscribe(STATE, callback);

/** Popouts → main window. */
export const sendCommand = (command: CommandMessage) => publish(COMMANDS, command);
export const onCommand = (callback: (command: CommandMessage) => void) => subscribe(COMMANDS, callback);

export function getPopoutType(): "chat" | "screenshare" | null {
  const type = new URLSearchParams(window.location.search).get("popout");
  return type === "chat" || type === "screenshare" ? type : null;
}

export function isPopout(): boolean {
  return getPopoutType() !== null;
}
