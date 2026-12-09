import { describe, expect, it } from "vitest";
import { callSecurityModel } from "../CallSecurity.js";
import type { E2EEStatus } from "@/lib/e2ee/call.js";

const fp = (c: string) => c.repeat(32);
const status = (roster: string[], epoch: number | null = 2): E2EEStatus => ({
  state: "encrypted",
  epoch,
  callCode: "12345 67890 12345 67890 12345 67890",
  roster: roster.map((userId) => ({ userId, fingerprint: fp(userId[0]) })),
});
const shown = (...ids: string[]) => ids.map((userId) => ({ userId, username: userId.toUpperCase() }));

describe("callSecurityModel", () => {
  it("warns of the holders the tracker flagged, hidden or twice in the keys", () => {
    const flags = [{ userId: "ghost", reason: "hidden" as const }, { userId: "tim", reason: "duplicate" as const }];
    const model = callSecurityModel(status(["me", "tim", "tim"]), "me", shown("me", "tim"), new Set(), [], flags);
    // The ghost has left the group already: the warning stays until it is acknowledged.
    expect(model.hidden).toEqual(["ghost"]);
    expect(model.duplicated).toEqual(["tim"]);
    expect(model.securing).toEqual([]);
    // With nothing flagged, a holder the call doesn't show isn't the model's to judge.
    expect(callSecurityModel(status(["me", "ghost"]), "me", shown("me"), new Set(), []).hidden).toEqual([]);
  });

  it("lists people shown in the call who don't hold keys yet", () => {
    const model = callSecurityModel(status(["me"]), "me", shown("me", "ana"), new Set(), []);
    expect(model.securing).toEqual(["ana"]);
  });

  it("flags nothing before this client has a roster of its own", () => {
    const model = callSecurityModel({ state: "securing", epoch: null, callCode: null, roster: [] }, "me", shown("me", "ana"), new Set(), []);
    expect(model.hidden).toEqual([]);
    expect(model.securing).toEqual([]);
  });

  it("never reports this client's own frames as unreadable", () => {
    const model = callSecurityModel(status(["me", "tim"]), "me", shown("me", "tim"), new Set(["me", "tim"]), []);
    expect(model.unreadable).toEqual(["tim"]);
  });
});
