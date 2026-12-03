/**
 * The room rules, as the client applies them. The server enforces the same rules
 * (crates/server/src/rooms.rs); docs/ROOMS.md states them in plain words.
 */

/** A room as the rules see it: who is in it and whether it's locked. */
export interface RoomOccupancy {
  id: string;
  name: string;
  isLocked: boolean;
  userIds: readonly string[];
}

/** Why a new room can't be opened right now. */
export type OpenRoomBlock =
  /** You're alone in a room already; a new one would only move you. */
  | { kind: "youAreAlone"; roomId: string; roomName: string }
  /** Someone is alone in an unlocked room; join them instead. */
  | { kind: "someoneAlone"; roomId: string; roomName: string; userId: string };

/**
 * Whether `selfId` may open a new room, given the server's rooms. Nobody opens a room while
 * someone sits alone in one (you included), so people gather instead of scattering into
 * one-person rooms. Someone alone in a locked room asked to be left alone, so they don't count.
 */
export function openRoomBlock(rooms: readonly RoomOccupancy[], selfId: string): OpenRoomBlock | null {
  const solo = rooms.filter((r) => r.userIds.length === 1);
  const mine = solo.find((r) => r.userIds[0] === selfId);
  if (mine) return { kind: "youAreAlone", roomId: mine.id, roomName: mine.name };
  const theirs = solo.find((r) => !r.isLocked);
  if (theirs) return { kind: "someoneAlone", roomId: theirs.id, roomName: theirs.name, userId: theirs.userIds[0] };
  return null;
}

/** "Room n" with the lowest n no listed room already uses. */
export function nextRoomName(takenNames: Iterable<string>): string {
  const taken = new Set(takenNames);
  let n = 1;
  while (taken.has(`Room ${n}`)) n++;
  return `Room ${n}`;
}
