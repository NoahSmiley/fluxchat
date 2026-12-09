import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeAudioContext, installMediaFakes } from "@/stores/__tests__/voice-fakes.js";
import { audioContext } from "@/lib/audioContext.js";
import {
  followOutputDevice, matchOutputDevice, playsOnOutput, resetAudioOutput, routeDocumentMedia,
} from "@/lib/audioOutput.js";

/**
 * The webview's sound on the output device chosen for voice (src/lib/audioOutput.ts): the device
 * found by its name among those the webview lists, the shared AudioContext and every media
 * element on it, and the system default when the webview doesn't list it.
 */

type Output = Pick<MediaDeviceInfo, "kind" | "deviceId" | "label">;
const output = (deviceId: string, label: string): Output => ({ kind: "audiooutput", deviceId, label });

/** What WebView2 lists once the app's pages hold the microphone permission. */
const WEBVIEW2: Output[] = [
  output("default", "Default - Speakers (Realtek(R) Audio)"),
  output("communications", "Communications - Headset Earphone (Arctis 7 Chat)"),
  output("a1", "Speakers (Realtek(R) Audio)"),
  output("b2", "Headset Earphone (Arctis 7 Chat)"),
  output("c3", "LG ULTRAGEAR (NVIDIA High Definition Audio)"),
  { kind: "audioinput", deviceId: "m1", label: "Headset Microphone (Arctis 7 Chat)" },
];

let listed: Output[] = WEBVIEW2;
const enumerateDevices = vi.fn(async () => listed);
const sinks = new Map<HTMLMediaElement, string>();
const setSinkId = vi.fn(async function (this: HTMLMediaElement, sinkId: string) {
  sinks.set(this, sinkId);
});

beforeEach(() => {
  installMediaFakes();
  resetAudioOutput();
  listed = WEBVIEW2;
  sinks.clear();
  setSinkId.mockClear();
  vi.stubGlobal("navigator", { ...navigator, mediaDevices: { enumerateDevices } });
  // jsdom's media elements have no setSinkId; Chromium's do.
  Object.defineProperty(HTMLMediaElement.prototype, "setSinkId", { value: setSinkId, configurable: true });
  Object.defineProperty(HTMLMediaElement.prototype, "sinkId", {
    get(this: HTMLMediaElement) { return sinks.get(this) ?? ""; },
    configurable: true,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete (HTMLMediaElement.prototype as { setSinkId?: unknown }).setSinkId;
  delete (HTMLMediaElement.prototype as { sinkId?: unknown }).sinkId;
  document.body.innerHTML = "";
});

describe("finding the engine's output device among the webview's", () => {
  it("by its Windows name, never Chromium's default or communications stand-ins", () => {
    expect(matchOutputDevice("Headset Earphone (Arctis 7 Chat)", WEBVIEW2)).toBe("b2");
    expect(matchOutputDevice("Speakers (Realtek(R) Audio)", WEBVIEW2)).toBe("a1");
    // Not the microphone of the same name, nor a case or spacing difference.
    expect(matchOutputDevice("  headset earphone (arctis 7 chat) ", WEBVIEW2)).toBe("b2");
  });

  it("with the kind Chromium adds on macOS", () => {
    const mac = [output("default", "Default - MacBook Pro Speakers (Built-in)"), output("x9", "MacBook Pro Speakers (Built-in)")];
    expect(matchOutputDevice("MacBook Pro Speakers", mac)).toBe("x9");
  });

  it("not at all when the webview lists none by name (no permission) or not this one", () => {
    expect(matchOutputDevice("Speakers (Realtek(R) Audio)", [output("", "")])).toBeNull();
    expect(matchOutputDevice("USB Speakers", WEBVIEW2)).toBeNull();
    expect(matchOutputDevice("", WEBVIEW2)).toBeNull();
  });
});

describe("the webview's sound on the chosen device", () => {
  it("takes the shared AudioContext there, and one made later", async () => {
    const ctx = audioContext() as unknown as FakeAudioContext;
    await followOutputDevice("Headset Earphone (Arctis 7 Chat)");
    expect(ctx.setSinkId).toHaveBeenLastCalledWith("b2");

    installMediaFakes();
    await followOutputDevice("Speakers (Realtek(R) Audio)");
    const later = audioContext() as unknown as FakeAudioContext;
    expect(later.setSinkId).toHaveBeenLastCalledWith("a1");
  });

  it("takes media elements there: those playing outside the document, those in it, and the next to start", async () => {
    const intro = playsOnOutput(new Audio());
    const attachment = document.body.appendChild(document.createElement("audio"));
    routeDocumentMedia();
    await followOutputDevice("Headset Earphone (Arctis 7 Chat)");
    expect(sinks.get(intro)).toBe("b2");
    expect(sinks.get(attachment)).toBe("b2");

    // A chat video starting later, and a soundboard clip.
    const video = document.body.appendChild(document.createElement("video"));
    video.dispatchEvent(new Event("play"));
    expect(sinks.get(video)).toBe("b2");
    expect(sinks.get(playsOnOutput(new Audio()))).toBe("b2");

    // An element that has finished is no longer followed.
    intro.dispatchEvent(new Event("ended"));
    await followOutputDevice("Speakers (Realtek(R) Audio)");
    expect(sinks.get(intro)).toBe("b2");
    expect(sinks.get(attachment)).toBe("a1");
  });

  it("goes back to the system default for no choice, and for a device the webview doesn't list", async () => {
    const ctx = audioContext() as unknown as FakeAudioContext;
    await followOutputDevice("Headset Earphone (Arctis 7 Chat)");
    await followOutputDevice(null);
    expect(ctx.setSinkId).toHaveBeenLastCalledWith("");

    await followOutputDevice("Headset Earphone (Arctis 7 Chat)");
    listed = [output("", "")];
    await followOutputDevice("Headset Earphone (Arctis 7 Chat)");
    expect(ctx.sinkId).toBe("");
  });

  it("goes where the latest choice says, whichever listing comes back first", async () => {
    const ctx = audioContext() as unknown as FakeAudioContext;
    let release: (list: Output[]) => void = () => {};
    enumerateDevices.mockImplementationOnce(() => new Promise<Output[]>((r) => { release = r; }));
    const slow = followOutputDevice("Speakers (Realtek(R) Audio)");
    await followOutputDevice("Headset Earphone (Arctis 7 Chat)");
    release(WEBVIEW2);
    await slow;
    expect(ctx.sinkId).toBe("b2");
  });

  it("leaves a context without setSinkId (WebKit's) on the system default", async () => {
    const ctx = audioContext() as unknown as { setSinkId?: unknown };
    delete ctx.setSinkId;
    await expect(followOutputDevice("Headset Earphone (Arctis 7 Chat)")).resolves.toBeUndefined();
  });
});
