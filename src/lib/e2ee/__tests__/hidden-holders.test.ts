// The hidden-holder rules (src/lib/e2ee/hidden-holders.ts, docs/E2EE.md "Hidden holders"),
// against the server's tricks: a ghost that blinks in and out of the group faster than any grace,
// a leaver kept in the group, a former occupant added back unseen, and a user in the keys twice.
import { describe, expect, it } from "vitest";
import { HiddenHolders, LEAVING_GRACE_MS, type Holder } from "../hidden-holders";

const fp = (c: string) => c.repeat(32);
const holders = (...ids: string[]): Holder[] => ids.map((userId) => ({ userId, fingerprint: fp(userId[0]) }));
const shown = (...ids: string[]) => new Set(ids);
const ids = (flags: { userId: string }[]) => flags.map((f) => f.userId);

describe("hidden holders", () => {
  it("flags at once a ghost that blinks in and out of the group, and keeps it flagged", () => {
    const h = new HiddenHolders("me");
    let now = 0;
    expect(h.check(holders("me", "tim"), shown("me", "tim"), now)).toEqual([]);
    // The server adds ghost-1 (never in the call) and executes; it removes it before any grace
    // would run out, then adds another under a fresh id, and so on.
    for (let round = 1; round <= 5; round++) {
      now += 1000;
      const flags = h.check(holders("me", "tim", `ghost-${round}`), shown("me", "tim"), now);
      expect(ids(flags), `round ${round}`).toContain(`ghost-${round}`);
      now += 1000;
      h.check(holders("me", "tim"), shown("me", "tim"), now);
    }
    // Every one of them is still in the warning, though none is in the group now.
    expect(ids(h.current()).sort()).toEqual(["ghost-1", "ghost-2", "ghost-3", "ghost-4", "ghost-5"]);
    expect(h.current().every((f) => f.reason === "hidden")).toBe(true);
    // Acknowledged: they are gone, so the warning clears.
    expect(h.acknowledge(holders("me", "tim"), shown("me", "tim"))).toEqual([]);
  });

  it("gives someone leaving the call the grace, and flags them after it", () => {
    const h = new HiddenHolders("me");
    h.check(holders("me", "ana"), shown("me", "ana"), 0);
    // ana left the call; the group drops her a moment later.
    expect(h.check(holders("me", "ana"), shown("me"), 100)).toEqual([]);
    expect(h.nextCheckAt()).toBe(100 + LEAVING_GRACE_MS);
    expect(h.check(holders("me", "ana"), shown("me"), 100 + LEAVING_GRACE_MS - 1)).toEqual([]);
    expect(h.check(holders("me"), shown("me"), 2000)).toEqual([]);
    // Kept in the group past it: flagged.
    const kept = new HiddenHolders("me");
    kept.check(holders("me", "ana"), shown("me", "ana"), 0);
    kept.check(holders("me", "ana"), shown("me"), 100);
    expect(ids(kept.check(holders("me", "ana"), shown("me"), 100 + LEAVING_GRACE_MS))).toEqual(["ana"]);
  });

  it("flags at once a former occupant added back while not shown", () => {
    const h = new HiddenHolders("me");
    h.check(holders("me", "ana"), shown("me", "ana"), 0);
    h.check(holders("me", "ana"), shown("me"), 100);
    // Out of the group (the exception ends), then back in it without being in the call.
    h.check(holders("me"), shown("me"), 200);
    expect(ids(h.check(holders("me", "ana"), shown("me"), 300))).toEqual(["ana"]);
  });

  it("flags someone who was a holder but never an occupant even while others leave", () => {
    const h = new HiddenHolders("me");
    // At our own join, everyone already in the call is shown: no false alarm.
    expect(h.check(holders("me", "tim", "ana"), shown("me", "tim", "ana"), 0)).toEqual([]);
    expect(ids(h.check(holders("me", "tim", "ana", "eve"), shown("me", "tim", "ana"), 10))).toEqual(["eve"]);
  });

  it("flags a user in the keys twice, ours included, until acknowledged and gone", () => {
    const h = new HiddenHolders("me");
    const twice = [...holders("me", "tim"), { userId: "me", fingerprint: fp("x") }];
    expect(h.check(twice, shown("me", "tim"), 0)).toEqual([{ userId: "me", reason: "duplicate" }]);
    // Acknowledged while still twice in the keys: it stays.
    expect(h.acknowledge(twice, shown("me", "tim"))).toEqual([{ userId: "me", reason: "duplicate" }]);
    h.check(holders("me", "tim"), shown("me", "tim"), 10);
    expect(h.current()).toEqual([{ userId: "me", reason: "duplicate" }]);
    expect(h.acknowledge(holders("me", "tim"), shown("me", "tim"))).toEqual([]);
  });

  it("keeps a hidden holder still in the group flagged through an acknowledgement", () => {
    const h = new HiddenHolders("me");
    h.check(holders("me", "ghost"), shown("me"), 0);
    expect(ids(h.acknowledge(holders("me", "ghost"), shown("me")))).toEqual(["ghost"]);
    expect(h.isFlagged("ghost")).toBe(true);
  });
});
