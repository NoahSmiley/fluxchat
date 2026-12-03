import { describe, it, expect } from "vitest";
import { gradeOf, readTransport } from "../callQuality.js";
import { avatarSizeFor, tileLayout } from "../tileLayout.js";

describe("readTransport", () => {
  it("takes the round trip from the selected candidate pair, and loss and jitter from the server's report", () => {
    const figures = readTransport([
      { type: "candidate-pair", nominated: false, state: "waiting", currentRoundTripTime: 0.5 },
      { type: "candidate-pair", nominated: true, state: "succeeded", currentRoundTripTime: 0.024 },
      { type: "remote-inbound-rtp", kind: "audio", fractionLost: 0.004, roundTripTime: 0.03, jitter: 0.0031 },
      { type: "remote-inbound-rtp", kind: "video", fractionLost: 0.5 },
    ]);
    expect(figures.rttMs).toBeCloseTo(24);
    expect(figures.lossPercent).toBeCloseTo(0.4);
    expect(figures.jitterMs).toBeCloseTo(3.1);
  });

  it("falls back to the report's round trip, and knows nothing from an empty report", () => {
    expect(readTransport([{ type: "remote-inbound-rtp", kind: "audio", roundTripTime: 0.08 }]).rttMs).toBeCloseTo(80);
    expect(readTransport([])).toEqual({ rttMs: null, lossPercent: null, jitterMs: null });
  });
});

describe("gradeOf", () => {
  it("grades by round trip and loss", () => {
    expect(gradeOf(24, 0.4)).toBe("good");
    expect(gradeOf(180, 0)).toBe("fair");
    expect(gradeOf(40, 3)).toBe("fair");
    expect(gradeOf(342, 0)).toBe("poor");
    expect(gradeOf(30, 7.8)).toBe("poor");
    expect(gradeOf(30, null)).toBe("good");
    expect(gradeOf(null, null)).toBe("unknown");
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
      expect(tileWidth).toBeGreaterThanOrEqual(220);
      expect(tileWidth).toBeLessThanOrEqual(440);
      expect(tileHeight).toBe(Math.round(tileWidth / 1.6));
    }
    // A short window: tiles stop at the minimum and the grid scrolls.
    expect(tileLayout(12, 700, 300).tileWidth).toBeGreaterThanOrEqual(220);
  });

  it("sizes avatars from 72 to 96 px", () => {
    expect(avatarSizeFor(440)).toBe(96);
    expect(avatarSizeFor(300)).toBe(80);
    expect(avatarSizeFor(220)).toBe(72);
  });
});
