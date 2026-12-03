import { describe, expect, it } from "vitest";
import { KnownKeys, type KnownKeysStore } from "../known-keys";

function memoryStore(): KnownKeysStore & { data: Map<string, string[]> } {
  const data = new Map<string, string[]>();
  return {
    data,
    get: async (userId) => data.get(userId),
    set: async (userId, fingerprints) => {
      data.set(userId, fingerprints);
    },
  };
}

describe("KnownKeys", () => {
  it("remembers first sightings quietly and reports a new key for a known user", async () => {
    const store = memoryStore();
    const known = new KnownKeys(store);
    expect(await known.observe([{ userId: "bob", fingerprint: "aa" }, { userId: "carol", fingerprint: "cc" }])).toEqual([]);
    expect(await known.observe([{ userId: "bob", fingerprint: "aa" }])).toEqual([]);
    expect(await known.observe([{ userId: "bob", fingerprint: "bb" }])).toEqual([{ userId: "bob", fingerprint: "bb", previously: ["aa"] }]);
    // Reported once; both keys are known from now on.
    expect(await known.observe([{ userId: "bob", fingerprint: "bb" }, { userId: "bob", fingerprint: "aa" }])).toEqual([]);
    expect(store.data.get("bob")).toEqual(["aa", "bb"]);

    // A later session reads what was stored.
    const later = new KnownKeys(store);
    expect(await later.observe([{ userId: "carol", fingerprint: "c2" }])).toEqual([{ userId: "carol", fingerprint: "c2", previously: ["cc"] }]);
  });

  it("serialises concurrent observations", async () => {
    const known = new KnownKeys(memoryStore());
    const [first, second] = await Promise.all([
      known.observe([{ userId: "dave", fingerprint: "d1" }]),
      known.observe([{ userId: "dave", fingerprint: "d2" }]),
    ]);
    expect(first).toEqual([]);
    expect(second).toEqual([{ userId: "dave", fingerprint: "d2", previously: ["d1"] }]);
  });

  it("keeps a bounded history per user", async () => {
    const store = memoryStore();
    const known = new KnownKeys(store);
    for (let i = 0; i < 40; i++) await known.observe([{ userId: "erin", fingerprint: `f${i}` }]);
    const erin = store.data.get("erin") ?? [];
    expect(erin).toHaveLength(32);
    expect(erin[erin.length - 1]).toBe("f39");
  });
});
