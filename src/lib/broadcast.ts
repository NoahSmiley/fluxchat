/** Main window → pop-outs. */
export interface VoiceStateMessage {
  type: "voice-state";
  connectedChannelId: string | null;
  /** The signed-in user's id: a pop-out watches only as `<userId>-viewer` (stream-identity.ts). */
  selfId: string | null;
  /** The member sharing. */
  screenSharerParticipantId: string | null;
  /** Who publishes it in the screen room: the member, or `<userId>-stream` (docs/STREAMING.md). */
  screenSharerIdentity: string | null;
  screenSharerUsername: string | null;
  /** That stream's own volume here (the main window plays its audio). */
  screenSharerStreamVolume?: { volume: number; muted: boolean } | null;
}

/** The screen room's frame keys (docs/E2EE.md), so a pop-out can decrypt the stream it shows. */
export interface ScreenKeysMessage {
  type: "screen-keys";
  /** Every live key per sender: LiveKit identity, key index, base64 key bytes. */
  keys: { identity: string; index: number; key: string }[];
  /**
   * The call's group as of its latest epoch (member user ids) and its live epochs, or null while there is none: the
   * pop-out shows a stream only from a member, decrypted under a current key, and destroys the
   * keys of anyone who left (src/lib/e2ee/verified-frames.ts).
   */
  group: { epoch: number; members: string[]; liveEpochs: number[] } | null;
}

export type StateMessage = VoiceStateMessage | ScreenKeysMessage;

/** Pop-outs → main window: send the state again; the watched stream's volume or mute changed there. */
type CommandMessage =
  | { type: "request-state" }
  | { type: "stream-volume"; userId: string; volume?: number; muted?: boolean };

/**
 * Pop-outs are separate webviews. Every message goes out as a Tauri event, which reaches across
 * them, and on a BroadcastChannel; both are listened to.
 */
const STATE = { tauriEvent: "flux-state", channel: "flux-state" };
const COMMANDS = { tauriEvent: "flux-command", channel: "flux-commands" };
type Route = typeof STATE;

type TauriEvents = typeof import("@tauri-apps/api/event");

const tauriEvents: Promise<TauriEvents | null> = import("@tauri-apps/api/event").catch(() => null);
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

export function getPopoutType(): "screenshare" | null {
  const type = new URLSearchParams(window.location.search).get("popout");
  return type === "screenshare" ? type : null;
}

export function isPopout(): boolean {
  return getPopoutType() !== null;
}
