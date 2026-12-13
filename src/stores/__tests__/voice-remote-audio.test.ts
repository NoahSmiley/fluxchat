import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { RemoteTrack } from "livekit-client";
import { FakeAudioContext, FakeGain, FakeRemoteTrack, installMediaFakes } from "./voice-fakes.js";

vi.mock("@/lib/debug.js", () => ({ dbg: vi.fn() }));

import { audioContext } from "@/lib/audioContext.js";
import { RemoteAudio } from "@/stores/voice/remote-audio.js";

const asTrack = (track: FakeRemoteTrack) => track as unknown as RemoteTrack;
/** The gain a track plays through: the Web Audio plugin livekit-client routes it through. */
const gainOf = (track: FakeRemoteTrack) => track.plugins[0] as FakeGain;

let audio: RemoteAudio;
let ctx: FakeAudioContext;

beforeEach(() => {
  installMediaFakes();
  ctx = audioContext() as unknown as FakeAudioContext;
  audio = new RemoteAudio(1, ctx as unknown as AudioContext);
});

afterEach(() => {
  audio.dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("RemoteAudio", () => {
  it("plays each track through its own gain, in the route livekit-client builds as it attaches", () => {
    const track = new FakeRemoteTrack();
    audio.add("TR1", asTrack(track), "bob", 0.5);

    expect(track.pluginsAtAttach).toEqual([gainOf(track)]);
    expect(gainOf(track).gain.value).toBe(0.5);
    // livekit-client mutes the element it routes into Web Audio; the element's volume is left alone.
    expect(track.element.volume).toBe(1);
  });

  it("applies volume changes to every track of a participant only", () => {
    const tracks = [new FakeRemoteTrack(), new FakeRemoteTrack(), new FakeRemoteTrack()];
    audio.add("TR1", asTrack(tracks[0]), "bob", 1);
    audio.add("TR2", asTrack(tracks[1]), "bob", 1);
    audio.add("TR3", asTrack(tracks[2]), "carol", 1);
    audio.setParticipantVolume("bob", 1.8);

    expect(tracks.map((t) => gainOf(t).gain.value)).toEqual([1.8, 1.8, 1]);
  });

  it("deafens and follows the speaker volume, times each participant's volume", () => {
    const track = new FakeRemoteTrack();
    audio.add("TR1", asTrack(track), "bob", 1.5);
    audio.setMasterVolume(0);
    expect(gainOf(track).gain.value).toBe(0);
    audio.setMasterVolume(1.4);
    expect(gainOf(track).gain.value).toBeCloseTo(2.1);
    // Each change glides there on the audio thread: a deafen or a volume change never clicks.
    expect(gainOf(track).gain.glides.map((v) => +v.toFixed(2))).toEqual([0, 2.1]);
  });

  it("drives element volume when there is no Web Audio", () => {
    const plain = new RemoteAudio(1, null);
    const track = new FakeRemoteTrack();
    plain.add("TR1", asTrack(track), "bob", 0.6);
    expect(track.setWebAudioPlugins).not.toHaveBeenCalled();
    expect(track.element.volume).toBeCloseTo(0.6);

    plain.setMasterVolume(0.5);
    expect(track.element.volume).toBeCloseTo(0.3);
    plain.setParticipantVolume("bob", 2);
    expect(track.element.volume).toBe(1);
    plain.dispose();
  });

  it("stops and detaches a removed track's element", () => {
    const track = new FakeRemoteTrack();
    audio.add("TR1", asTrack(track), "bob", 1);
    const gain = gainOf(track);
    audio.remove("TR1");

    expect(track.detach).toHaveBeenCalledWith(track.element);
    expect(track.element.pause).toHaveBeenCalled();
    expect(track.element.srcObject).toBeNull();
    expect(gain.disconnect).toHaveBeenCalled();
  });

  it("replaces a re-subscribed track instead of playing it twice", () => {
    const first = new FakeRemoteTrack();
    audio.add("TR1", asTrack(first), "bob", 1);
    audio.add("TR1", asTrack(new FakeRemoteTrack()), "bob", 1);

    expect(first.element.pause).toHaveBeenCalled();
  });

  it("keeps the app's AudioContext awake while a track plays, and lets it sleep after", async () => {
    vi.useFakeTimers();
    await ctx.suspend();
    const track = new FakeRemoteTrack();
    audio.add("TR1", asTrack(track), "bob", 1);
    expect(ctx.resume).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(ctx.state).toBe("running");

    audio.dispose();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(ctx.state).toBe("suspended");
    // The context is the app's: leaving a call never closes it.
    expect(ctx.close).not.toHaveBeenCalled();
    expect(track.element.pause).toHaveBeenCalled();
  });
});
