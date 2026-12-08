import { describe, expect, it } from "vitest";
import { alignRange, itemAt, lookAt, planWindow, prefixSums, rangeFor, sumSlots, type WindowEntry } from "../messageWindow.js";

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

describe("looking again as messages arrive", () => {
  const history = (n: number) => Array.from({ length: n }, (_, i) => ({ key: `m${i}` }));

  it("asks only about the new items, and the ones still waiting, when the list only grew", () => {
    const items = history(10_000);
    const first = lookAt(null, items, ["deps"], (i) => i === 3);
    expect(first.checked.unmeasured).toEqual([3]);

    const grown = [...items, { key: "new1" }, { key: "new2" }];
    const asked: number[] = [];
    const next = lookAt(first, grown, ["deps"], (i) => {
      asked.push(i);
      return i === 10_001;
    });
    expect(asked).toEqual([3, 10_000, 10_001]);
    expect(next.checked.unmeasured).toEqual([10_001]);
    expect(next.checked.keyIndex.get("new2")).toBe(10_001);
    expect(next.checked.keyIndex.get("m42")).toBe(42);
    expect(next.checked).toMatchObject({ from: 10_000, base: first.checked });
  });

  it("looks at everything again when anything else changed", () => {
    const items = history(50);
    const first = lookAt(null, items, ["a"], () => false);
    const count = (look: (waiting: (i: number) => boolean) => unknown) => {
      let asked = 0;
      look(() => { asked++; return false; });
      return asked;
    };
    // Other deps (reactions, the row being edited).
    expect(count((w) => lookAt(first, [...items, { key: "x" }], ["b"], w))).toBe(51);
    // An item before the end replaced (an edit, or a divider moved).
    const edited = [...items];
    edited[20] = { key: "m20" };
    expect(count((w) => lookAt(first, edited, ["a"], w))).toBe(50);
    // Older messages loaded above.
    expect(count((w) => lookAt(first, [{ key: "older" }, ...items], ["a"], w))).toBe(51);
  });

  it("sums the same slots as summing them all, building on the last sums", () => {
    const slotOf = (heights: (number | undefined)[]) => (i: number) => heights[i];
    const heights = Array.from({ length: 2_000 }, (_, i) => 40 + (i % 7));
    const items = history(2_000);
    const look1 = lookAt(null, items, [], () => false);
    const sums1 = sumSlots(null, look1.checked, items.length, Infinity, slotOf(heights));

    // Two messages arrive; the first is measured, the second not yet.
    const grownHeights = [...heights, 52, undefined];
    const grown = [...items, { key: "a" }, { key: "b" }];
    const look2 = lookAt(look1, grown, [], (i) => i === 2_001);
    const asked: number[] = [];
    const sums2 = sumSlots(sums1, look2.checked, grown.length, Infinity, (i) => {
      asked.push(i);
      return grownHeights[i];
    });
    expect(asked).toEqual([2_000, 2_001]);
    const full = sumSlots(null, look2.checked, grown.length, Infinity, slotOf(grownHeights));
    expect([...sums2.prefix]).toEqual([...full.prefix]);

    // A row far up measured again (an image loaded): summed again from there.
    const changed = [...grownHeights];
    changed[1_500] = 300;
    const again: number[] = [];
    const sums3 = sumSlots(sums2, look2.checked, grown.length, 1_500, (i) => {
      again.push(i);
      return changed[i];
    });
    expect(again[0]).toBe(1_500);
    expect(again).toHaveLength(502);
    expect([...sums3.prefix]).toEqual([...sumSlots(null, look2.checked, grown.length, Infinity, slotOf(changed)).prefix]);
  });

  it("moves the estimates before the new items with the average, asking only for the new ones", () => {
    const heights: (number | undefined)[] = [40, undefined, 40, 40, 80];
    const look1 = lookAt(null, history(4), [], (i) => heights[i] === undefined);
    const sums1 = sumSlots(null, look1.checked, 4, Infinity, (i) => heights[i]);
    expect(sums1.slots[1]).toBe(40);
    const look2 = lookAt(look1, [...look1.items, { key: "x" }], [], (i) => i === 1);
    const asked: number[] = [];
    const sums2 = sumSlots(sums1, look2.checked, 5, Infinity, (i) => {
      asked.push(i);
      return heights[i];
    });
    expect(asked).toEqual([4]);
    // Item 1 is an estimate: the average moved to 50, and the sums after it with it.
    expect(sums2.slots[1]).toBe(50);
    expect([...sums2.prefix]).toEqual([...sumSlots(null, look2.checked, 5, Infinity, (i) => heights[i]).prefix]);
    expect(sums2.prefix[5]).toBe(250);
  });

  it("builds on a history mostly not measured as cheaply as on one measured", () => {
    // 10,000 items, only the newest 50 measured (the rest passed by too fast to mount).
    const items = history(10_000);
    const heights = (i: number) => (i >= 9_950 ? 40 + (i % 3) : undefined);
    const waiting = (i: number) => heights(i) === undefined;
    const look1 = lookAt(null, items, [], waiting);
    const sums1 = sumSlots(null, look1.checked, items.length, Infinity, heights);
    const grown = [...items, { key: "new" }];
    const look2 = lookAt(look1, grown, [], (i) => i < 9_950);
    let asked = 0;
    const sums2 = sumSlots(sums1, look2.checked, grown.length, Infinity, (i) => {
      asked++;
      return i === 10_000 ? 90 : heights(i);
    });
    expect(asked).toBe(1);
    expect([...sums2.prefix]).toEqual([...sumSlots(null, look2.checked, grown.length, Infinity, (i) => (i === 10_000 ? 90 : heights(i))).prefix]);
  });
});
