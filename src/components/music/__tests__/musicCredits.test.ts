import { describe, expect, it } from "vitest";
import type { MusicCurrent, MusicEntry } from "@/types/shared.js";
import { musicCredits, sentence } from "../format.js";

const entry: MusicEntry = {
  id: "e1", source: "library", sourceId: "t1", title: "So What", artist: "Miles Davis", durationMs: 245_000,
  addedBy: "u-maya", addedByName: "maya",
};
const maya = { userId: "u-maya", username: "maya" };
const tim = { userId: "u-tim", username: "tim" };
const sam = { userId: "u-sam", username: "sam" };
const playing = (changes: Partial<MusicCurrent> = {}): MusicCurrent => ({ entry, startedAt: 1, pausedAt: null, loading: false, ...changes });

describe("musicCredits", () => {
  it("says who queued a track that came up in turn, as an older server sends it", () => {
    expect(musicCredits(playing())).toEqual(["added by maya"]);
  });

  it("says once that the one who added it also started it", () => {
    expect(musicCredits(playing({ startedBy: maya }))).toEqual(["played by maya"]);
  });

  it("names whoever else started it, and never who paused or resumed it", () => {
    const current = playing({ startedBy: tim, toggled: { paused: true, by: sam } });
    expect(musicCredits(current)).toEqual(["added by maya", "started by tim"]);
    expect(sentence(musicCredits(current))).toBe("Added by maya · started by tim");
    expect(musicCredits({ ...current, toggled: { paused: false, by: maya } })).toEqual(["added by maya", "started by tim"]);
  });

  it("keeps who queued it and who started it when compact", () => {
    expect(musicCredits(playing({ startedBy: tim, toggled: { paused: false, by: sam } }), null, true)).toEqual(["added by maya", "started by tim"]);
  });

  it("calls you you", () => {
    expect(musicCredits(playing({ startedBy: maya, toggled: { paused: true, by: tim } }), "u-maya")).toEqual(["played by you"]);
    expect(musicCredits(playing({ startedBy: { userId: "u-tim", username: "tim" } }), "u-tim")).toEqual(["added by maya", "started by you"]);
  });

  it("names nobody for a pause Flux made", () => {
    expect(musicCredits(playing({ startedAt: null, pausedAt: 5, startedBy: maya, toggled: { paused: true } }))).toEqual(["played by maya"]);
  });
});
