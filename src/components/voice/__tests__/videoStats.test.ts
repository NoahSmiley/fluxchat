import { describe, it, expect } from "vitest";
import { inboundVideo, videoStatsDetail } from "../useVideoStats.js";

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
      },
    ]));
    expect(stats).toEqual({
      codec: "H.264", receiveMs: 22, jitterMs: 12, lostPercent: 0.3, framesDropped: 4, freezes: 2, freezeSeconds: 0.75,
    });
  });

  it("leaves out what the report doesn't have", () => {
    const stats = inboundVideo(report([{ id: "v1", type: "inbound-rtp", kind: "video" }]));
    expect(stats.jitterMs).toBeUndefined();
    expect(stats.lostPercent).toBeUndefined();
    expect(stats.freezes).toBeUndefined();
  });
});

describe("the stats' tooltip", () => {
  it("lists how the stream arrives, a line each", () => {
    expect(videoStatsDetail({
      width: 1920, height: 1080, fps: 60, receiveMs: 22, jitterMs: 12, lostPercent: 0.3,
      framesDropped: 4, framesSkipped: 9, freezes: 2, freezeSeconds: 0.75,
    })).toBe([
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
