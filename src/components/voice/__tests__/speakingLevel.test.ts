import { afterEach, describe, expect, it, vi } from "vitest";
import { useVoiceStore } from "@/stores/voice/index.js";
import { clearSpeakingLevels, setSpeakingLevels } from "@/stores/voice/levels.js";
import { speakingLevelOf } from "../speakingLevel.js";
import { trackLevel, wakeLevels } from "@/components/ui/avatarLevel.js";

const base = useVoiceStore.getState();

afterEach(() => {
  useVoiceStore.setState(base, true);
  clearSpeakingLevels();
  vi.unstubAllGlobals();
});

describe("speaking rings and muting", () => {
  it("switch off at once when you mute, even while you're still flagged as speaking", () => {
    useVoiceStore.setState({ localIdentity: "me", isMuted: false, speakingUserIds: new Set(["me"]), participants: [] });
    setSpeakingLevels([["me", 0.3]]);
    expect(speakingLevelOf("me")()).toBeGreaterThan(0);

    useVoiceStore.setState({ isMuted: true });
    expect(speakingLevelOf("me")()).toBeLessThan(0);
  });

  it("switch off at once when someone else mutes", () => {
    useVoiceStore.setState({
      localIdentity: "me",
      speakingUserIds: new Set(["bob"]),
      participants: [{ userId: "bob", username: "bob", isMuted: false, isDeafened: false }],
    });
    expect(speakingLevelOf("bob")()).toBeGreaterThan(0);

    useVoiceStore.setState({ participants: [{ userId: "bob", username: "bob", isMuted: true, isDeafened: false }] });
    expect(speakingLevelOf("bob")()).toBeLessThan(0);
  });

  it("drop the ring in one frame on a mute, but fade it when speech ends", () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
    let t = 0;
    const step = () => { t += 16; frames.shift()?.(t); };
    const ring = () => Number(el.style.opacity || 0);

    const el = document.createElement("span");
    let level = 0.8;
    const stop = trackLevel(el, () => level, 3);
    for (let i = 0; i < 20; i++) step();
    expect(ring()).toBeGreaterThan(0.9);

    // A level source says when it changes; the loop sleeps in between.
    level = 0; // the sentence ended: the ring fades over a few frames
    wakeLevels();
    step();
    expect(ring()).toBeGreaterThan(0);

    level = 0.8;
    wakeLevels();
    for (let i = 0; i < 20; i++) step();
    level = -1; // muted: gone on the next frame
    wakeLevels();
    step();
    expect(ring()).toBe(0);
    stop();
  });

  it("ask for no frames while every ring shows its level, and wake when someone starts speaking", () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
    let t = 0;
    const drain = () => {
      for (let i = 0; i < 200 && frames.length > 0; i++) { t += 16; frames.shift()!(t); }
    };

    useVoiceStore.setState({ localIdentity: "me", isMuted: false, participants: [], speakingUserIds: new Set() });
    const el = document.createElement("span");
    const stop = trackLevel(el, speakingLevelOf("bob"), 3);
    drain();
    expect(frames).toHaveLength(0);
    expect(Number(el.style.opacity || 0)).toBe(0);

    useVoiceStore.setState({ speakingUserIds: new Set(["bob"]) });
    expect(frames).toHaveLength(1);
    drain();
    expect(frames).toHaveLength(0);
    // Flagged as speaking without a measured level: half strength, 0.55 + 0.45 * 0.625.
    expect(el.style.opacity).toBe("0.831");

    setSpeakingLevels([["bob", 0.3]]);
    expect(frames).toHaveLength(1);
    drain();
    stop();
  });
});
