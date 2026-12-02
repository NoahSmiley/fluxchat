import { describe, it, expect, vi } from "vitest";
import type { Room } from "livekit-client";
import { FakeRoom } from "./voice-fakes.js";

vi.mock("livekit-client", async () => (await import("./voice-fakes.js")).fakeLiveKitModule());
vi.mock("@/lib/debug.js", () => ({ dbg: vi.fn() }));

import { BitrateController, setAudioBitrate, uplinkPacketLoss } from "@/stores/voice/bitrate.js";

async function roomWithMic() {
  const room = new FakeRoom();
  await room.localParticipant.setMicrophoneEnabled(true);
  return { room, sender: room.localParticipant.micTrack.sender, asRoom: room as unknown as Room };
}

describe("BitrateController", () => {
  it("starts at the channel bitrate and never exceeds it", () => {
    const controller = new BitrateController(128_000);
    expect(controller.bitrate).toBe(128_000);
    for (let i = 0; i < 6; i++) expect(controller.next(0)).toBeNull();
  });

  it("cuts by 20% on heavy loss and 10% on moderate loss", () => {
    const controller = new BitrateController(100_000);
    expect(controller.next(6)).toBe(80_000);
    expect(controller.next(3)).toBe(72_000);
  });

  it("holds between 1% and 2% loss, which also resets the good streak", () => {
    const controller = new BitrateController(100_000);
    controller.next(6);
    expect(controller.next(0.5)).toBeNull();
    expect(controller.next(0.5)).toBeNull();
    expect(controller.next(1.5)).toBeNull();
    expect(controller.next(0.5)).toBeNull();
    expect(controller.next(0.5)).toBeNull();
    expect(controller.next(0.5)).toBe(88_000);
  });

  it("climbs back 10% per three good polls up to the ceiling", () => {
    const controller = new BitrateController(100_000);
    controller.next(6);
    const climbed = [1, 2, 3, 4, 5, 6].map(() => controller.next(0)).filter((b) => b !== null);
    expect(climbed).toEqual([88_000, 96_800]);
    [1, 2, 3].forEach(() => controller.next(0));
    expect(controller.bitrate).toBe(100_000);
  });

  it("never drops below 32 kbps", () => {
    const controller = new BitrateController(36_000);
    expect(controller.next(50)).toBe(32_000);
    expect(controller.next(50)).toBeNull();
  });
});

describe("setAudioBitrate", () => {
  it("caps the encoder of each local audio track", async () => {
    const { sender, asRoom } = await roomWithMic();
    setAudioBitrate(asRoom, 64_000);
    expect(sender.encodings[0].maxBitrate).toBe(64_000);
  });

  it("skips senders without encodings", async () => {
    const { sender, asRoom } = await roomWithMic();
    sender.encodings = [];
    setAudioBitrate(asRoom, 64_000);
    expect(sender.setParameters).not.toHaveBeenCalled();
  });
});

describe("uplinkPacketLoss", () => {
  it("reads the SFU's receiver report for the mic", async () => {
    const { sender, asRoom } = await roomWithMic();
    sender.getStats.mockResolvedValue(new Map<string, unknown>([
      ["out", { type: "outbound-rtp", kind: "audio", packetsSent: 1000 }],
      ["rr", { type: "remote-inbound-rtp", kind: "audio", fractionLost: 0.031 }],
    ]));
    expect(await uplinkPacketLoss(asRoom)).toBeCloseTo(3.1);
  });

  it("is unknown before the first receiver report or without a mic", async () => {
    const { asRoom } = await roomWithMic();
    expect(await uplinkPacketLoss(asRoom)).toBeNull();
    expect(await uplinkPacketLoss(new FakeRoom() as unknown as Room)).toBeNull();
  });
});
