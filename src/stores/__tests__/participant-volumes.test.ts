import { beforeEach, describe, expect, it } from "vitest";
import { loadParticipantVolumes, saveParticipantVolumes } from "../voice/settings.js";

describe("per-person volume", () => {
  beforeEach(() => localStorage.clear());

  it("is kept across launches", () => {
    saveParticipantVolumes({ maya: 0.53, tim: 1.4 });
    expect(loadParticipantVolumes()).toEqual({ maya: 0.53, tim: 1.4 });
  });

  it("doesn't store 100%, and back at 100% a person is forgotten", () => {
    saveParticipantVolumes({ maya: 0.53 });
    saveParticipantVolumes({ maya: 1 });
    expect(loadParticipantVolumes()).toEqual({});
  });

  it("ignores anything that isn't a volume", () => {
    localStorage.setItem("flux-participant-volumes", JSON.stringify({ a: 0.5, b: "loud", c: -1, d: 3, e: null }));
    expect(loadParticipantVolumes()).toEqual({ a: 0.5 });
    localStorage.setItem("flux-participant-volumes", "not json");
    expect(loadParticipantVolumes()).toEqual({});
  });
});
