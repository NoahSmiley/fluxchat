import { describe, it, expect } from "vitest";
import type { NativeStats } from "@/stores/voice/native.js";
import { gradeOf, qualityDetail, readRtt, voiceGrade, worseOf } from "../callQuality.js";
import { avatarSizeFor, TILE_GAP, tileLayout } from "../tileLayout.js";

describe("readRtt", () => {
  it("takes the round trip from the selected candidate pair, and knows nothing from an empty report", () => {
    expect(readRtt([
      { type: "candidate-pair", nominated: true, state: "succeeded", currentRoundTripTime: 0.024 },
      { type: "candidate-pair", nominated: false, state: "waiting", currentRoundTripTime: 0.5 },
    ])).toBeCloseTo(24);
    expect(readRtt([])).toBeNull();
  });
});

describe("gradeOf", () => {
  it("grades by round trip", () => {
    expect(gradeOf(24)).toBe("good");
    expect(gradeOf(180)).toBe("fair");
    expect(gradeOf(342)).toBe("poor");
    expect(gradeOf(null)).toBe("unknown");
  });
});

describe("voiceGrade", () => {
  const stats = (connection: NativeStats["connection"], playoutTargetMs: number) => ({ connection, playoutTargetMs }) as NativeStats;

  it("grades the voice engine by how deep jitter pushes its playout buffer", () => {
    expect(voiceGrade(stats("connected", 20), false)).toBe("good");
    expect(voiceGrade(stats("connected", 45), false)).toBe("fair");
    expect(voiceGrade(stats("connected", 72), false)).toBe("poor");
    // Audio that arrived too late since the last report is poor however shallow the buffer.
    expect(voiceGrade(stats("connected", 20), true)).toBe("poor");
  });

  it("knows nothing while connecting and calls a dropped link poor", () => {
    expect(voiceGrade(null, false)).toBe("unknown");
    expect(voiceGrade(stats("connecting", 20), false)).toBe("unknown");
    expect(voiceGrade(stats("reconnecting", 20), false)).toBe("poor");
    expect(voiceGrade(stats("disconnected", 20), false)).toBe("poor");
  });
});

describe("worseOf", () => {
  it("takes the worse of two grades, ignoring one not measured yet", () => {
    expect(worseOf("good", "poor")).toBe("poor");
    expect(worseOf("fair", "good")).toBe("fair");
    expect(worseOf("unknown", "fair")).toBe("fair");
    expect(worseOf("good", "unknown")).toBe("good");
    expect(worseOf("unknown", "unknown")).toBe("unknown");
  });
});

describe("qualityDetail", () => {
  it("says the grade with the figures behind it, in the readout's words", () => {
    expect(qualityDetail({ grade: "good", reconnecting: false, rttMs: 24.4, jitterMs: 20 })).toBe("Good connection: 24 ms round trip, 20 ms jitter buffer");
    expect(qualityDetail({ grade: "fair", reconnecting: false, rttMs: null, jitterMs: 45 })).toBe("Fair connection: 45 ms jitter buffer");
    expect(qualityDetail({ grade: "unknown", reconnecting: false, rttMs: null, jitterMs: null })).toBe("Measuring the connection");
    expect(qualityDetail({ grade: "poor", reconnecting: true, rttMs: null, jitterMs: null })).toBe("Reconnecting");
  });
});

describe("tileLayout", () => {
  const W = 1088;
  const H = 720;
  const rows = (count: number) => {
    const { columns } = tileLayout(count, W, H);
    return Array.from({ length: Math.ceil(count / columns) }, (_, r) => Math.min(columns, count - r * columns));
  };

  it("fills rows before stacking them", () => {
    expect(rows(1)).toEqual([1]);
    expect(rows(2)).toEqual([2]);
    expect(rows(3)).toEqual([3]);
    expect(rows(5)).toEqual([3, 2]);
    expect(rows(9)).toEqual([3, 3, 3]);
    expect(rows(12)).toEqual([4, 4, 4]);
  });

  it("keeps tiles between the minimum and maximum width, and scrolls past that", () => {
    for (let n = 1; n <= 12; n++) {
      const { tileWidth, tileHeight } = tileLayout(n, W, H);
      expect(tileWidth).toBeGreaterThanOrEqual(176);
      expect(tileWidth).toBeLessThanOrEqual(440);
      expect(tileHeight).toBe(Math.round(tileWidth / 1.6));
    }
    // A short window: tiles stop at the minimum and the grid scrolls.
    expect(tileLayout(12, 700, 300).tileWidth).toBeGreaterThanOrEqual(176);
  });

  it("fits up to nine people in the smallest window, and scrolls only past that", () => {
    // The grid's content box in a 940 x 560 window, after the rail, sidebar, header and controls.
    const w = 588;
    const h = 358;
    const fits = (count: number) => {
      const { columns, tileHeight } = tileLayout(count, w, h);
      const rowCount = Math.ceil(count / columns);
      return rowCount * tileHeight + (rowCount - 1) * TILE_GAP <= h;
    };
    // Five people: three over two, not two columns with the fifth out of view.
    expect(tileLayout(5, w, h).columns).toBe(3);
    for (let n = 1; n <= 9; n++) expect(fits(n)).toBe(true);
    expect(fits(10)).toBe(false);
  });

  it("sizes avatars from 56 to 96 px", () => {
    expect(avatarSizeFor(440)).toBe(96);
    expect(avatarSizeFor(300)).toBe(80);
    expect(avatarSizeFor(220)).toBe(72);
    expect(avatarSizeFor(188)).toBe(56);
  });
});
