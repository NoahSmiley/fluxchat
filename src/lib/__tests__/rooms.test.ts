import { describe, expect, it } from "vitest";
import { nextRoomName, openRoomBlock, type RoomOccupancy } from "../rooms.js";

const room = (id: string, userIds: string[], isLocked = false): RoomOccupancy => ({ id, name: `Room ${id}`, isLocked, userIds });

describe("openRoomBlock", () => {
  it("allows a room when nobody is in one", () => {
    expect(openRoomBlock([], "me")).toBeNull();
  });

  it("blocks you while you're alone in a room", () => {
    expect(openRoomBlock([room("1", ["me"])], "me")).toEqual({ kind: "youAreAlone", roomId: "1", roomName: "Room 1" });
  });

  it("blocks you while you're alone even in a locked room", () => {
    expect(openRoomBlock([room("1", ["me"], true)], "me")?.kind).toBe("youAreAlone");
  });

  it("sends you to someone sitting alone", () => {
    expect(openRoomBlock([room("1", ["tim", "ana"]), room("2", ["kai"])], "me"))
      .toEqual({ kind: "someoneAlone", roomId: "2", roomName: "Room 2", userId: "kai" });
  });

  it("ignores someone alone in a locked room", () => {
    expect(openRoomBlock([room("1", ["kai"], true)], "me")).toBeNull();
  });

  it("allows splitting off a room that has company", () => {
    expect(openRoomBlock([room("1", ["me", "tim"])], "me")).toBeNull();
  });
});

describe("nextRoomName", () => {
  it("takes the lowest free number", () => {
    expect(nextRoomName([])).toBe("Room 1");
    expect(nextRoomName(["Room 1", "Room 3"])).toBe("Room 2");
    expect(nextRoomName(["Room 2"])).toBe("Room 1");
  });
});
