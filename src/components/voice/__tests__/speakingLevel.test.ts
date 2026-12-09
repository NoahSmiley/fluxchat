import { afterEach, describe, expect, it, vi } from "vitest";
import { useVoiceStore } from "@/stores/voice/index.js";
import { speakingLevelOf } from "../speakingLevel.js";
import { trackLevel, wakeLevels } from "@/components/ui/avatarLevel.js";

const base = useVoiceStore.getState();

afterEach(() => {
  useVoiceStore.setState(base, true);
  vi.unstubAllGlobals();
});

describe("speaking rings and muting", () => {
  it("switch off at once when you mute, even while you're still flagged as speaking", () => {
    useVoiceStore.setState({ localIdentity: "me", isMuted: false, transmitting: true, speakingUserIds: new Set(["me"]), participants: [] });
    expect(speakingLevelOf("me")()).toBeGreaterThan(0);

    useVoiceStore.setState({ isMuted: true });
    expect(speakingLevelOf("me")()).toBe(0);
  });

  // Push to talk waiting for its key, or the server holding the microphone back: not muted, but
  // nothing is sent, so your ring never lights.
  it("stay off for you while the microphone isn't sent, muted or not", () => {
    useVoiceStore.setState({ localIdentity: "me", isMuted: false, transmitting: false, speakingUserIds: new Set(["me"]), participants: [] });
    expect(speakingLevelOf("me")()).toBe(0);
    useVoiceStore.setState({ transmitting: true });
    expect(speakingLevelOf("me")()).toBeGreaterThan(0);
  });

  it("switch off at once when someone else mutes", () => {
    useVoiceStore.setState({
      localIdentity: "me",
      speakingUserIds: new Set(["bob"]),
      participants: [{ userId: "bob", username: "bob", isMuted: false, isDeafened: false }],
    });
    expect(speakingLevelOf("bob")()).toBeGreaterThan(0);

    useVoiceStore.setState({ participants: [{ userId: "bob", username: "bob", isMuted: true, isDeafened: false }] });
    expect(speakingLevelOf("bob")()).toBe(0);
  });

  it("come on and go at once, with no fade, as speech starts and ends", () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
    let t = 0;
    const step = () => { t += 16; frames.shift()?.(t); };
    // The opacity written is what shows on the next paint: the ring has no transition (Avatar.css).
    const opacity = () => Number(el.style.opacity);

    const el = document.createElement("span");
    let level = 0.8;
    const stop = trackLevel(el, () => level, 3);
    expect(opacity()).toBe(0);
    step();
    expect(opacity()).toBe(1);

    // A level source says when it changes; nothing runs in between.
    level = 0; // the sentence ended
    wakeLevels();
    step();
    expect(opacity()).toBe(0);

    level = 0.8;
    wakeLevels();
    step();
    expect(opacity()).toBe(1);
    level = -1; // anything below silence is silence
    wakeLevels();
    step();
    expect(opacity()).toBe(0);
    // Nothing tells the ring how to get there: there is only on and off.
    expect(el.getAttributeNames()).toEqual(["style"]);
    stop();
  });

  it("write each ring once per change, not once a frame", () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
    let t = 0;
    const drain = () => {
      let ran = 0;
      for (; ran < 200 && frames.length > 0; ran++) { t += 16; frames.shift()!(t); }
      return ran;
    };
    const el = document.createElement("span");
    const writes: string[] = [];
    let level = 0.5;
    const stop = trackLevel(el, () => level, 3);
    const style = el.style;
    const set = style.setProperty.bind(style);
    Object.defineProperty(style, "opacity", { configurable: true, set: (v: string) => { writes.push(v); set("opacity", v); }, get: () => style.getPropertyValue("opacity") });

    // Coming on, then a sentence ending: a frame and a write each.
    expect(drain()).toBe(1);
    level = 0;
    wakeLevels();
    wakeLevels();
    expect(drain()).toBe(1);
    expect(writes.map(Number)).toEqual([0.831, 0]);

    // Nothing changed: a wake reads the level and writes nothing.
    wakeLevels();
    expect(drain()).toBe(1);
    expect(writes).toHaveLength(2);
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
    // Speaking: half strength, 0.55 + 0.45 * 0.625.
    expect(el.style.opacity).toBe("0.831");
    stop();
  });
});
