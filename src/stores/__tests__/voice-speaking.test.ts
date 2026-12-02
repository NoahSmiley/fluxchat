import { describe, it, expect } from "vitest";
import { SpeakingDetector } from "@/stores/voice/speaking.js";

/** Feeds the same level until the moving average settles. */
function settle(detector: SpeakingDetector, level: number, start = 0) {
  let changed: Set<string> | null = null;
  for (let t = start; t < start + 1000; t += 50) changed = detector.update([["a", level]], t) ?? changed;
  return changed;
}

describe("SpeakingDetector", () => {
  it("ignores levels below the start threshold", () => {
    const detector = new SpeakingDetector();
    expect(settle(detector, 0.05)).toBeNull();
  });

  it("reports a participant who gets loud", () => {
    const detector = new SpeakingDetector();
    expect(detector.update([["a", 0.5]], 0)).toEqual(new Set(["a"]));
  });

  it("keeps speaking at levels between the stop and start thresholds", () => {
    const detector = new SpeakingDetector();
    detector.update([["a", 0.5]], 0);
    expect(settle(detector, 0.04, 50)).toBeNull();
  });

  it("holds speaking for half a second after the level drops", () => {
    const detector = new SpeakingDetector();
    detector.update([["a", 0.5]], 0);
    let stoppedAt = -1;
    for (let t = 50; t <= 2000 && stoppedAt < 0; t += 50) {
      if (detector.update([["a", 0]], t)) stoppedAt = t;
    }
    expect(stoppedAt).toBeGreaterThanOrEqual(550);
    expect(stoppedAt).toBeLessThan(1000);
  });

  it("only reports changes", () => {
    const detector = new SpeakingDetector();
    detector.update([["a", 0.5]], 0);
    expect(detector.update([["a", 0.5]], 50)).toBeNull();
  });

  it("drops participants who are gone", () => {
    const detector = new SpeakingDetector();
    detector.update([["a", 0.5], ["b", 0.5]], 0);
    expect(detector.update([["a", 0.5]], 50)).toEqual(new Set(["a"]));
  });
});
