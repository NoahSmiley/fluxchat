import { beforeEach, describe, expect, it } from "vitest";
import {
  formatReceived, formatTarget, parseReceived, parseTarget, viewersReceived,
} from "@/stores/voice/stream-report.js";
import { clearStreamSamples, noteStreamSample, streamDiagnostics } from "@/stores/voice/stream-diagnostics.js";
import { nativeStreamDetails, nativeStreamSummary } from "@/components/voice/nativeStreamText.js";
import type { NativeStreamStats } from "@/stores/voice/native.js";

const stats = (over: Partial<NativeStreamStats> = {}): NativeStreamStats => ({
  codec: "h264", mode: "motion", captureWidth: 1920, captureHeight: 1080, targetFps: 60, width: 1920, height: 1080, fps: 60,
  heldBy: "", captureFps: 60, encodedFps: 60, sentFps: 60, sentKbps: 12_300, keyframes: 2, encodeMs: 5.7, encodeMaxMs: 6.1,
  bitrateKbps: 11_900, targetKbps: 12_000, droppedQueue: 0, droppedEncoder: 0, droppedSend: 0, droppedWebrtc: 0,
  packetSendDelayMs: 1.2, rttMs: 3, fractionLost: 0, qualityLimitation: "none",
  lowWidth: 1280, lowHeight: 720, lowFps: 60, lowKbps: 3_000, lowTargetKbps: 2_900, lowLost: 0,
  ...over,
});

describe("what a stream is asked to be and what its viewers get, said in the room", () => {
  it("round-trips the target and a viewer's report", () => {
    expect(parseTarget(formatTarget({ width: 1920, height: 1080, fps: 60 }))).toEqual({ width: 1920, height: 1080, fps: 60 });
    expect(parseTarget("square")).toBeNull();
    expect(parseTarget("")).toBeNull();
    const r = { fps: 57, width: 1280, height: 720, lossPercent: 1.2, freezes: 1 };
    expect(formatReceived(r)).toBe("57,1280,720,12,1");
    expect(parseReceived(formatReceived(r))).toEqual(r);
    expect(parseReceived("")).toBeNull();
    expect(parseReceived("1,2,3")).toBeNull();
  });

  it("lists, for the streamer, each member watching their stream, from the window or its pop-out", () => {
    const remotes: { identity: string; attributes: Record<string, string> }[] = [
      { identity: "bob", attributes: { "flux.watching": "dana", "flux.received": "59,1920,1080,0,0" } },
      // Popped out: the pop-out reports, the window says who it watches.
      { identity: "carl", attributes: { "flux.watching": "dana" } },
      { identity: "carl-viewer", attributes: { "flux.received": "44,1280,720,31,2" } },
      // Watching someone else's stream.
      { identity: "erin", attributes: { "flux.watching": "bob", "flux.received": "60,1920,1080,0,0" } },
    ];
    expect(Object.fromEntries(viewersReceived(remotes, "dana"))).toEqual({
      bob: { fps: 59, width: 1920, height: 1080, lossPercent: 0, freezes: 0 },
      carl: { fps: 44, width: 1280, height: 720, lossPercent: 3.1, freezes: 2 },
    });
  });
});

describe("the streamer's readout", () => {
  it("says what is sent, measured, with the preset's target only beside a rate that misses it", () => {
    expect(nativeStreamSummary(stats(), "h264")).toBe("1920×1080 · 60 fps · H.264 · 12.3 Mbps");
    expect(nativeStreamSummary(stats({ sentFps: 48, width: 1280, height: 720 }), "h264")).toBe("1280×720 · 48 fps, target 60 · H.264 · 12.3 Mbps");
  });

  it("goes stage by stage, says what holds the stream back, and what each viewer gets", () => {
    const rows = Object.fromEntries(nativeStreamDetails(
      stats({ captureFps: 57.4, heldBy: "upload", width: 1280, height: 720 }),
      "Apple H.264 (HW)",
      [{ name: "bob", received: { fps: 59, width: 1280, height: 720, lossPercent: 0, freezes: 0 } }],
    ).map((r) => [r.label, r.value]));
    expect(rows.Captured).toBe("1920×1080, 57 fps, target 60");
    expect(rows.Encoded).toBe("1280×720, 60 fps, 5.7 ms a frame (6.1 ms worst)");
    expect(rows.Sent).toBe("60 fps, 12.3 Mbps (12.0 Mbps allowed)");
    expect(rows["Held back by"]).toBe("The server's upload, shared by its viewers");
    expect(rows["Low layer"]).toBe("1280×720, 60 fps, 3.0 Mbps, for slow connections");
    expect(rows.bob).toBe("1280×720, 59 fps");
  });
});

describe("a stream's figures in Copy diagnostics", () => {
  beforeEach(() => clearStreamSamples());

  it("summarises the last seconds of streaming and watching, and lists the latest", () => {
    for (let i = 0; i < 30; i++) noteStreamSample("streaming", { sentFps: i < 20 ? 60 : 48, size: i < 25 ? "1920x1080" : "1280x720" }, 1_000 * i);
    noteStreamSample("watching", { shownFps: 57, decodedFps: -1 }, 40_000);
    const text = streamDiagnostics();
    expect(text).toContain("=== Stream ===");
    expect(text).toContain("Streaming, 30 s from");
    expect(text).toContain("sentFps mean 56, min 48, max 60");
    expect(text).toContain("size 1920x1080 x25, 1280x720 x5");
    expect(text).toContain("Watching, 1 s");
    expect(text).toContain("shownFps mean 57");
    // Not measured: left out rather than read as a zero.
    expect(text).not.toContain("decodedFps mean");
    expect(text.split("\n").filter((l) => l.includes("sentFps=")).length).toBe(10);
  });

  it("says when there is nothing", () => {
    expect(streamDiagnostics()).toContain("Not streaming or watching");
  });
});
