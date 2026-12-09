import { RoomEvent, type Room } from "livekit-client";
import { dbg } from "@/lib/debug.js";

/**
 * Keeps a webview room on the identity this client must have (docs/E2EE.md, "Whose connection
 * it is"): `<userId>` in the screen room, `<userId>-viewer` in a pop-out's. The server picks a
 * token's identity, and LiveKit hands a reconnecting client whatever identity the server says.
 * Checked now and after every reconnect; on a mismatch the room is disconnected and `onMismatch`
 * hears why. Returns the function that stops watching.
 */
export function guardIdentity(room: Room, expected: string, onMismatch: (reason: string) => void): () => void {
  const check = () => {
    const actual = room.localParticipant.identity;
    if (actual === expected) return true;
    const reason = `the server connected this client as ${JSON.stringify(actual)}, not ${JSON.stringify(expected)}`;
    dbg("voice", `${reason}; disconnecting`);
    void room.disconnect();
    onMismatch(reason);
    return false;
  };
  const onReconnected = () => void check();
  room.on(RoomEvent.Reconnected, onReconnected);
  check();
  return () => {
    room.off(RoomEvent.Reconnected, onReconnected);
  };
}
