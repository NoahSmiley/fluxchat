import { describe, it, expect } from "vitest";
import { formatVideoStats, inboundRates, inboundVideo, videoStatsDetail } from "../useVideoStats.js";

function report(entries: Record<string, unknown>[]): RTCStatsReport {
  const map = new Map(entries.map((e) => [e.id as string, e]));
  return map as unknown as RTCStatsReport;
}

describe("a received stream's stats", () => {
  it("reads how the video arrives", () => {
    const stats = inboundVideo(report([
      { id: "c1", type: "codec", mimeType: "video/H264" },
      { id: "a1", type: "inbound-rtp", kind: "audio", packetsLost: 50, packetsReceived: 50 },
      {
        id: "v1", type: "inbound-rtp", kind: "video", codecId: "c1",
        jitterBufferDelay: 1.8, jitterBufferEmittedCount: 100, totalDecodeTime: 0.4, framesDecoded: 100,
        jitter: 0.012, packetsLost: 3, packetsReceived: 997, framesDropped: 4, freezeCount: 2, totalFreezesDuration: 0.75,
        bytesReceived: 1_500_000,
      },
    ]));
    expect(stats).toEqual({
      codec: "H.264", receiveMs: 22, jitterMs: 12, framesDecoded: 100, bytesReceived: 1_500_000, packetsLost: 3,
      packetsReceived: 997, framesDropped: 4, freezes: 2, freezeSeconds: 0.75,
    });
  });

  it("leaves out what the report doesn't have", () => {
    const stats = inboundVideo(report([{ id: "v1", type: "inbound-rtp", kind: "video" }]));
    expect(stats.jitterMs).toBeUndefined();
    expect(stats.packetsLost).toBeUndefined();
    expect(stats.freezes).toBeUndefined();
  });

  // The readout's frame rate and loss were the start's totals: a stream that froze for a while
  // still read "60 fps" from frames handed on, and 0.3% lost since it opened. Now each second's.
  it("measures each second: frames decoded, what arrived and what was lost", () => {
    const before = { framesDecoded: 1000, bytesReceived: 10_000_000, packetsLost: 10, packetsReceived: 9000 };
    const now = { framesDecoded: 1057, bytesReceived: 11_500_000, packetsLost: 20, packetsReceived: 9990 };
    expect(inboundRates(now, before, 1)).toEqual({ decodedFps: 57, kbps: 12_000, lostPercent: 1 });
    expect(inboundRates(now, null, 1)).toEqual({});
  });
});

describe("the readout", () => {
  it("is what is shown, with the streamer's target beside a frame rate that misses it", () => {
    const stats = { width: 1280, height: 720, fps: 57, codec: "H.264", kbps: 3100 };
    expect(formatVideoStats(stats)).toBe("1280×720 · 57 fps · H.264 · 3.1 Mbps");
    expect(formatVideoStats(stats, { width: 1920, height: 1080, fps: 60 })).toBe("1280×720 · 57 fps, target 60 · H.264 · 3.1 Mbps");
    // A target the measurement meets isn't said twice.
    expect(formatVideoStats({ ...stats, fps: 60 }, { width: 1280, height: 720, fps: 60 })).toBe("1280×720 · 60 fps · H.264 · 3.1 Mbps");
  });
});

describe("the stats' tooltip", () => {
  it("lists how the stream arrives, a line each", () => {
    expect(videoStatsDetail({
      width: 1280, height: 720, fps: 57, decodedFps: 60, receiveMs: 22, jitterMs: 12, lostPercent: 0.3,
      framesDropped: 4, framesSkipped: 9, freezes: 2, freezeSeconds: 0.75,
    }, { width: 1920, height: 1080, fps: 60 })).toBe([
      "57 frames shown a second, 60 decoded, the stream's target 60",
      "1280×720 received of 1920×1080",
      "22 ms in the jitter buffer and decoder",
      "Network jitter 12 ms, 0.30% of packets lost",
      "4 frames dropped, 9 not shown",
      "2 freezes, 0.8 s in all",
    ].join("\n"));
  });

  it("says so when nothing froze, and is empty before any stats", () => {
    expect(videoStatsDetail({ width: 1, height: 1, fps: 1, freezes: 0 })).toBe("No freezes");
    expect(videoStatsDetail({ width: 1, height: 1, fps: 1 })).toBeUndefined();
  });
});
