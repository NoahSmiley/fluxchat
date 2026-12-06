import { describe, expect, it } from "vitest";
import { alignRange, itemAt, planWindow, prefixSums, rangeFor, type WindowEntry } from "../messageWindow.js";

// Items: d = day divider, m = message. Slots in px.
const KINDS = "dmmmdmmmmdmm";
const SLOTS = [32, 60, 24, 24, 32, 44, 24, 200, 24, 32, 60, 24];
const prefix = prefixSums(SLOTS);
const isDivider = (i: number) => KINDS[i] === "d";
const keyOf = (i: number) => `k${i}`;
const show = (entries: WindowEntry[]) => entries.map((e) => ("space" in e ? `[${e.space}]` : String(e.index))).join(" ");

describe("prefixSums and itemAt", () => {
  it("sums slots and finds the item at a height", () => {
    expect(prefix[0]).toBe(0);
    expect(prefix[3]).toBe(116);
    expect(prefix[SLOTS.length]).toBe(SLOTS.reduce((a, b) => a + b, 0));
    expect(itemAt(prefix, 0)).toBe(0);
    expect(itemAt(prefix, 31.9)).toBe(0);
    expect(itemAt(prefix, 32)).toBe(1);
    expect(itemAt(prefix, -50)).toBe(0);
    expect(itemAt(prefix, 1e9)).toBe(SLOTS.length);
  });

  it("covers a band of the list with the items that touch it", () => {
    // 92..116 is item 2; 116 is where item 3 starts.
    expect(rangeFor(prefix, 92, 116)).toEqual([2, 3]);
    expect(rangeFor(prefix, 92, 117)).toEqual([2, 4]);
    expect(rangeFor(prefix, -100, 1e9)).toEqual([0, SLOTS.length]);
  });
});

describe("alignRange", () => {
  it("starts after a message and ends on one", () => {
    // Starting at the message after a divider takes the divider too.
    expect(alignRange(5, 7, KINDS.length, isDivider)).toEqual([4, 7]);
    // Ending on a divider takes the message after it.
    expect(alignRange(6, 10, KINDS.length, isDivider)).toEqual([6, 11]);
    expect(alignRange(-3, 99, KINDS.length, isDivider)).toEqual([0, KINDS.length]);
  });
});

describe("planWindow", () => {
  it("renders everything when one range covers it", () => {
    expect(show(planWindow([[0, KINDS.length]], prefix, isDivider, keyOf))).toBe("0 1 2 3 4 5 6 7 8 9 10 11");
  });

  it("puts spacers exactly as tall as the items they stand for", () => {
    const entries = planWindow([[6, 9]], prefix, isDivider, keyOf);
    expect(show(entries)).toBe(`[${prefix[6]}] 6 7 8 [${prefix[12] - prefix[9]}]`);
    // Every px is accounted for.
    const total = entries.reduce((sum, e) => sum + ("space" in e ? e.space : SLOTS[e.index]), 0);
    expect(total).toBe(prefix[12]);
  });

  it("merges ranges that touch, keeps islands apart, and never starts right after a divider", () => {
    // Item 1 follows the divider at 0, so its island takes the divider along.
    const entries = planWindow([[6, 8], [1, 2], [8, 9], [11, 12]], prefix, isDivider, keyOf);
    expect(show(entries)).toBe(`0 1 [${prefix[6] - prefix[2]}] 6 7 8 [${prefix[11] - prefix[9]}] 11`);
  });

  it("keys spacers by the item after them, so mounted rows keep their places", () => {
    const keys = planWindow([[2, 3], [7, 8]], prefix, isDivider, keyOf).flatMap((e) => ("space" in e ? [e.key] : []));
    expect(keys).toEqual(["space-top", "space-k7", "space-end"]);
  });
});
