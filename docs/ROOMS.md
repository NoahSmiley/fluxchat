# Rooms

Rooms are the voice spaces people open and close as they need them. These are the rules. The
server enforces them (`crates/server/src/rooms.rs`); the app follows the same opening rule to
show or hide "Create room" (`src/lib/rooms.ts`).

## Opening a room

- Anyone in the server can open a room, **unless someone is sitting alone in one**. Then you
  join them instead.
- That includes you: while you're alone in a room, you can't open another. A new one would only
  move you.
- Someone alone in a **locked** room doesn't count. They locked it to be left alone, so the rest
  of the server can still open rooms.
- Splitting off is fine: if you're in a room with company, you can open a new one and move to it.
- "Create room" is pinned to the foot of the sidebar. It folds away while the rule says no and
  comes back the moment it says yes. The server refuses (409) a room the rule doesn't allow.
- Opening a room puts you in it. Rooms are named Room 1, Room 2, and so on, taking the lowest
  free number. Whoever runs a room can rename it.

## Who's in a room

- A room is listed only while someone is in it. People are listed in the order they joined.
- A room closes 2 minutes after the last person leaves (`ROOM_CLEANUP_DELAY_SECS`). Coming back
  within that keeps it, name and all. A room nobody ever joins closes the same way.
- Restarting the server closes every room.

## Running a room

- Whoever opened the room runs it: rename, lock and unlock, let in people who knock.
- Admins and the owner can do all of that in every room, and can move people between rooms.
- When the person running a room leaves and others stay, the room passes to whoever has been in
  it longest. An empty room keeps its runner, in case they come back.

## Locked rooms

A locked room lets in:

- the person running it, admins and the owner;
- everyone who was inside when it was locked;
- people let in after knocking;
- people invited by someone who can get in (anyone may invite to an unlocked room, but only
  people who can get into a locked room may invite to it);
- people an admin moves there.

Everyone else knocks. Being let in lasts until the room closes, so a dropped connection doesn't
mean knocking again. The server checks this both when handing out the voice token and when
someone joins, so the lock holds whatever app is asking.
