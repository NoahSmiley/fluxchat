import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { RemoteTrack } from "livekit-client";
import { FakeAudioContext, FakeGain, FakeRemoteTrack, installMediaFakes, routesTo } from "./voice-fakes.js";

vi.mock("@/lib/debug.js", () => ({ dbg: vi.fn() }));

import { RemoteAudio } from "@/stores/voice/remote-audio.js";

const asTrack = (track: FakeRemoteTrack) => track as unknown as RemoteTrack;

let audio: RemoteAudio;
let ctx: FakeAudioContext;

function participantGain(index = 0): FakeGain {
  return [...ctx.sources[index].outputs][0] as FakeGain;
}

function masterGain(): FakeGain {
  return [...participantGain().outputs][0] as FakeGain;
}

beforeEach(() => {
  installMediaFakes();
  audio = new RemoteAudio(1, "");
  ctx = FakeAudioContext.created[0];
});

afterEach(() => {
  audio.dispose();
  vi.unstubAllGlobals();
});

describe("RemoteAudio", () => {
  it("routes each track through its participant's gain and the master gain", () => {
    const track = new FakeRemoteTrack();
    audio.add("TR1", asTrack(track), "bob", 0.5);

    expect(routesTo(ctx.sources[0], ctx.destination)).toBe(true);
    expect(participantGain().gain.value).toBe(0.5);
    expect(masterGain().gain.value).toBe(1);
    // Chromium applies element.volume before the source node; touching both would attenuate twice.
    expect(track.element.volume).toBe(1);
  });

  it("applies volume changes to every track of a participant only", () => {
    audio.add("TR1", asTrack(new FakeRemoteTrack()), "bob", 1);
    audio.add("TR2", asTrack(new FakeRemoteTrack()), "bob", 1);
    audio.add("TR3", asTrack(new FakeRemoteTrack()), "carol", 1);
    audio.setParticipantVolume("bob", 1.8);

    expect([0, 1, 2].map((i) => participantGain(i).gain.value)).toEqual([1.8, 1.8, 1]);
  });

  it("deafens and adjusts speaker volume through the master gain", () => {
    audio.add("TR1", asTrack(new FakeRemoteTrack()), "bob", 1);
    audio.setMasterVolume(0);
    expect(masterGain().gain.value).toBe(0);
    audio.setMasterVolume(1.4);
    expect(masterGain().gain.value).toBe(1.4);
  });

  it("drives element volume when the Web Audio route cannot be built", () => {
    ctx.createMediaElementSource = () => { throw new Error("already connected"); };
    const track = new FakeRemoteTrack();
    audio.add("TR1", asTrack(track), "bob", 0.6);
    expect(track.element.volume).toBeCloseTo(0.6);

    audio.setMasterVolume(0.5);
    expect(track.element.volume).toBeCloseTo(0.3);
    audio.setParticipantVolume("bob", 2);
    expect(track.element.volume).toBe(1);
  });

  it("routes output to the chosen device", () => {
    audio.setOutputDevice("headset");
    expect(ctx.setSinkId).toHaveBeenCalledWith("headset");
  });

  it("stops and detaches a removed track's element", () => {
    const track = new FakeRemoteTrack();
    audio.add("TR1", asTrack(track), "bob", 1);
    audio.remove("TR1");

    expect(track.detach).toHaveBeenCalledWith(track.element);
    expect(track.element.pause).toHaveBeenCalled();
    expect(track.element.srcObject).toBeNull();
    expect(routesTo(ctx.sources[0], ctx.destination)).toBe(false);
  });

  it("replaces a re-subscribed track instead of playing it twice", () => {
    const first = new FakeRemoteTrack();
    audio.add("TR1", asTrack(first), "bob", 1);
    audio.add("TR1", asTrack(new FakeRemoteTrack()), "bob", 1);

    expect(first.element.pause).toHaveBeenCalled();
  });

  it("releases everything on dispose", () => {
    const track = new FakeRemoteTrack();
    audio.add("TR1", asTrack(track), "bob", 1);
    audio.dispose();

    expect(track.element.pause).toHaveBeenCalled();
    expect(ctx.close).toHaveBeenCalled();
  });
});
