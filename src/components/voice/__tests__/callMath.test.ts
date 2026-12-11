import { describe, it, expect } from "vitest";
import type { NativeStats } from "@/stores/voice/native.js";
import { gradeOf, qualityDetail, readRtt, voiceGrade, worseOf } from "../callQuality.js";
import { STAGE_COLUMN, STAGE_GAP, STRIP_GAP, stageFit, stageSize, stripColumn } from "../stageLayout.js";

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

describe("stageFit", () => {
  // The stage's content box in the default window (1280 x 800) and the smallest (940 x 560), with
  // the room's music strip under it, as measured in the app.
  const LARGE = { w: 928, h: 546 };
  const SMALL = { w: 588, h: 306 };
  const NAME = 26;
  const rows = (count: number, { w, h }: { w: number; h: number }) => {
    const { perRow } = stageFit(count, w, h);
    return Array.from({ length: Math.ceil(count / perRow) }, (_, r) => Math.min(perRow, count - r * perRow));
  };
  const fits = (count: number, { w, h }: { w: number; h: number }) => {
    const { size, perRow } = stageFit(count, w, h);
    const rowCount = Math.ceil(count / perRow);
    const column = Math.max(size, STAGE_COLUMN);
    return rowCount * (size + NAME) + (rowCount - 1) * STAGE_GAP <= h && perRow * column + (perRow - 1) * STAGE_GAP <= w;
  };

  it("takes its size from the headcount: 112 alone, 96 up to four, 80 for six, 72 for nine, 64 for a dozen", () => {
    expect([1, 2, 4, 5, 6, 7, 9, 10, 12].map(stageSize)).toEqual([112, 96, 96, 80, 80, 72, 72, 64, 64]);
    for (const n of [1, 3, 6, 9, 12]) expect(stageFit(n, LARGE.w, LARGE.h).size).toBe(stageSize(n));
  });

  it("keeps rows even: six in one row, seven as four over three, a dozen as six over six", () => {
    expect(rows(1, LARGE)).toEqual([1]);
    expect(rows(4, LARGE)).toEqual([4]);
    expect(rows(6, LARGE)).toEqual([6]);
    expect(rows(7, LARGE)).toEqual([4, 3]);
    expect(rows(9, LARGE)).toEqual([5, 4]);
    expect(rows(12, LARGE)).toEqual([6, 6]);
  });

  it("fits 1 to 12 people in the smallest window without scrolling, stepping the faces down to fit", () => {
    for (let n = 1; n <= 12; n++) {
      expect(fits(n, SMALL)).toBe(true);
      expect(fits(n, LARGE)).toBe(true);
    }
    // Five columns fit across, so a dozen is three rows of four, at the largest size those fit.
    expect(stageFit(12, SMALL.w, SMALL.h)).toEqual({ size: 56, perRow: 4 });
    expect(stageFit(3, SMALL.w, SMALL.h)).toEqual({ size: 96, perRow: 3 });
  });

  it("narrows the strip under a stream to keep a dozen in sight in the default window, then slides", () => {
    // The strip's content box: 944px wide in the default window, 604 in the smallest.
    expect(stripColumn(6, 944)).toBe(72);
    expect(stripColumn(12, 944)).toBe(67);
    expect(12 * stripColumn(12, 944) + 11 * STRIP_GAP).toBeLessThanOrEqual(944);
    expect(stripColumn(6, 604)).toBe(72);
    // Too many to fit even at 56: it keeps 56 and slides sideways.
    expect(stripColumn(12, 604)).toBe(56);
  });

  it("goes no smaller than 48: past that the stage scrolls", () => {
    expect(stageFit(12, SMALL.w, 200).size).toBe(48);
    expect(stageFit(30, SMALL.w, SMALL.h).size).toBe(48);
    expect(fits(30, SMALL)).toBe(false);
  });
});
