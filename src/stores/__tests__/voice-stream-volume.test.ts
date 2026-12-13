import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RemoteTrack } from "livekit-client";
import { FakeAudioContext, FakeGain, FakeRemoteTrack, installMediaFakes } from "./voice-fakes.js";

vi.mock("@/lib/debug.js", () => ({ dbg: vi.fn() }));

import { audioContext } from "@/lib/audioContext.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { RemoteAudio } from "@/stores/voice/remote-audio.js";
import { streamAudioKey } from "@/stores/voice/room-events.js";
import { loadParticipantVolumes, loadStreamVolumes, saveStreamVolumes, streamLevel } from "@/stores/voice/settings.js";

const asTrack = (track: FakeRemoteTrack) => track as unknown as RemoteTrack;
const gainOf = (track: FakeRemoteTrack) => track.plugins[0] as FakeGain;

describe("a stream's own volume", () => {
  beforeEach(() => {
    localStorage.clear();
    installMediaFakes();
    useVoiceStore.setState({ streamVolumes: {}, participantVolumes: {} });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("is kept per streamer across launches, apart from their voice", () => {
    useVoiceStore.getState().setStreamVolume("maya", 0.4);
    useVoiceStore.getState().setStreamMuted("tim", true);
    expect(useVoiceStore.getState().streamVolumes).toEqual({ maya: { volume: 0.4, muted: false }, tim: { volume: 1, muted: true } });
    expect(loadStreamVolumes()).toEqual({ maya: { volume: 0.4, muted: false }, tim: { volume: 1, muted: true } });
    // Their voice is untouched.
    expect(useVoiceStore.getState().participantVolumes).toEqual({});
    expect(loadParticipantVolumes()).toEqual({});
    // Back at 100% and unmuted, a streamer is forgotten; nonsense is ignored.
    saveStreamVolumes({ maya: { volume: 1, muted: false } });
    expect(loadStreamVolumes()).toEqual({});
    localStorage.setItem("flux-stream-volumes", JSON.stringify({ a: { volume: 0.5 }, b: { volume: 3 }, c: "loud", d: null }));
    expect(loadStreamVolumes()).toEqual({ a: { volume: 0.5, muted: false } });
  });

  it("plays the stream's audio at its level under the call's volume, and muted at nothing", () => {
    const audio = new RemoteAudio(0.8, audioContext() as unknown as FakeAudioContext as unknown as AudioContext);
    const stream = new FakeRemoteTrack();
    const voice = new FakeRemoteTrack();
    audio.add("TR1", asTrack(stream), streamAudioKey("maya"), streamLevel({ volume: 1.5, muted: false }));
    audio.add("TR2", asTrack(voice), "maya", 1);
    expect(gainOf(stream).gain.value).toBeCloseTo(1.2);
    // Her voice's volume doesn't move her stream, nor her stream's her voice.
    audio.setParticipantVolume("maya", 2);
    expect(gainOf(stream).gain.value).toBeCloseTo(1.2);
    audio.setParticipantVolume(streamAudioKey("maya"), streamLevel({ volume: 1.5, muted: true }));
    expect(gainOf(stream).gain.value).toBe(0);
    expect(gainOf(voice).gain.value).toBeCloseTo(1.6);
    audio.setParticipantVolume(streamAudioKey("maya"), streamLevel({ volume: 0.5, muted: false }));
    audio.setMasterVolume(0.5);
    expect(gainOf(stream).gain.value).toBeCloseTo(0.25);
    audio.dispose();
  });

  it("is as it comes for a streamer never set", () => {
    expect(streamLevel(undefined)).toBe(1);
  });
});
