import { describe, it, expect, vi } from "vitest";
import type { MusicCurrent } from "@/types/shared.js";

vi.mock("@/lib/api/index.js", () => ({ getMusicClock: vi.fn() }));

import * as api from "@/lib/api/index.js";
import { cantKeepUp, correction, median, roomPosition, shownPosition } from "@/stores/music/sync.js";
import { measureClock, offsetFromSample, serverNow } from "@/stores/music/clock.js";
import { fileQuality, formatTime, opusReason, streamLabel } from "@/components/music/format.js";

const current = (changes: Partial<MusicCurrent> = {}): MusicCurrent => ({
  entry: { id: "e", source: "library", sourceId: "t", title: "T", artist: "A", durationMs: 200_000, addedBy: "u", addedByName: "u" },
  startedAt: 10_000, pausedAt: null, loading: false, ...changes,
});

describe("the room's timeline", () => {
  it("is server time since position 0, and nothing while paused or loading", () => {
    expect(roomPosition(current(), 12_500)).toBe(2_500);
    expect(roomPosition(current(), 9_000)).toBe(-1_000);
    expect(roomPosition(current({ startedAt: null, pausedAt: 5_000 }), 12_500)).toBeNull();
    expect(roomPosition(current({ loading: true }), 12_500)).toBeNull();
    expect(roomPosition(null, 0)).toBeNull();
  });

  it("shows on the bar as the timeline's place, else where it paused, held to the track (as the phone's)", () => {
    expect(shownPosition(current({ startedAt: null, pausedAt: 2_000 }), 9_000)).toBe(2_000);
    expect(shownPosition(current(), 12_500)).toBe(2_500);
    expect(shownPosition(current(), 9_000)).toBe(0);
    expect(shownPosition(current(), 999_000)).toBe(200_000);
    expect(shownPosition(current({ loading: true }), 12_500)).toBe(0);
    expect(shownPosition(null, 0)).toBe(0);
  });
});

describe("following it", () => {
  it("leaves a player under 20 ms off alone", () => {
    expect(correction(15, false)).toEqual({ seek: false, rate: 1, correcting: false });
    expect(correction(-19, false)).toEqual({ seek: false, rate: 1, correcting: false });
  });

  it("slows a player that is ahead and speeds one behind, by at most 3%, down to 8 ms", () => {
    expect(correction(25, false)).toEqual({ seek: false, rate: 0.975, correcting: true });
    expect(correction(-25, false)).toEqual({ seek: false, rate: 1.025, correcting: true });
    expect(correction(250, false).rate).toBe(0.97);
    expect(correction(-250, false).rate).toBe(1.03);
    // Once correcting, it goes on until within 8 ms.
    expect(correction(12, true)).toEqual({ seek: false, rate: 0.988, correcting: true });
    expect(correction(5, true)).toEqual({ seek: false, rate: 1, correcting: false });
  });

  it("jumps when more than 300 ms off", () => {
    expect(correction(301, false).seek).toBe(true);
    expect(correction(-2_000, true).seek).toBe(true);
  });

  it("reads the middle of the last few drifts", () => {
    expect(median([5, 900, 7])).toBe(7);
    expect(median([1, 3])).toBe(2);
  });

  it("drops to Opus when the element stands still while its data keeps coming", () => {
    const checks = (n: number, starved: number, gone = 0) => [
      ...Array.from({ length: starved }, () => ({ moved: false, fed: true })),
      ...Array.from({ length: gone }, () => ({ moved: false, fed: false })),
      ...Array.from({ length: n - starved - gone }, () => ({ moved: true, fed: true })),
    ];
    // Five checks a second: a fifth of twenty seconds standing still, fed, is a slow connection.
    expect(cantKeepUp(checks(100, 20), 5)).toBe(true);
    // A seek's moment of buffering is not.
    expect(cantKeepUp(checks(100, 3), 5)).toBe(false);
    // Nor a server that went away: nothing came.
    expect(cantKeepUp(checks(100, 2, 40), 5)).toBe(false);
    // And nothing is judged before ten seconds.
    expect(cantKeepUp(checks(40, 30), 5)).toBe(false);
  });
});

describe("the server's clock", () => {
  it("is the server's time against the middle of the round trip", () => {
    expect(offsetFromSample(1_000, 1_550, 100)).toBe(500);
  });

  it("keeps the sample with the shortest round trip", async () => {
    // Round trips of 40, 4 and 30 ms (the rest fail); the 4 ms one says the server is 250 ms ahead.
    const trips = [40, 4, 30];
    let call = 0;
    const perf = vi.spyOn(performance, "now");
    let t = 0;
    perf.mockImplementation(() => t);
    vi.mocked(api.getMusicClock).mockImplementation(async () => {
      const trip = trips[call++];
      if (trip === undefined) throw new Error("offline");
      const sentAt = Date.now();
      t += trip;
      return { now: sentAt + trip / 2 + (trip === 4 ? 250 : 900) };
    });
    await measureClock(true);
    perf.mockRestore();
    expect(Math.round(serverNow() - Date.now())).toBe(250);
  });
});

describe("what a listener is told about the audio", () => {
  it("says what plays in a word or two, and why Opus when lossless was chosen", () => {
    const playing = (codec: string, lossless: boolean, bitrate: number, reason: "connection" | "budget" | "share" | null = null) =>
      ({ codec, lossless, bitrate, reason, buffering: false, matchDb: null });
    expect(streamLabel(playing("opus", false, 256_000))).toBe("Opus 256");
    expect(streamLabel(playing("flac", true, 900_000))).toBe("Lossless");
    expect(streamLabel(playing("mp3", false, 320_000))).toBe("MP3 320");
    expect(streamLabel({ codec: null, lossless: false, bitrate: null, reason: null, buffering: false, matchDb: null })).toBeNull();
    expect(opusReason(playing("opus", false, 256_000, "budget"))).toBe("upload full");
    expect(opusReason(playing("opus", false, 256_000, "share"))).toBe("screen share on");
    expect(opusReason(playing("opus", false, 256_000, "connection"))).toBe("your connection");
    expect(opusReason(playing("opus", false, 256_000))).toBeNull();
    // The file's own figures, for the line's title.
    expect(fileQuality({ codec: "flac", lossless: true, bitDepth: 24, sampleRate: 96_000 })).toBe("FLAC · 24-bit · 96 kHz");
    expect(fileQuality({ codec: "mp3", lossless: false, bitrate: 320_000 })).toBe("MP3 · 320 kbps");
    expect(fileQuality(undefined)).toBeNull();
    expect(formatTime(224_900)).toBe("3:44");
  });
});
