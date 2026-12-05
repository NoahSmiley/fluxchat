import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { KeybindAction } from "@/stores/keybinds.js";

const voice = vi.hoisted(() => ({ setMuted: vi.fn(), toggleMute: vi.fn(), toggleDeafen: vi.fn() }));

vi.mock("@/stores/voice/index.js", async () => {
  const { create } = await import("zustand");
  return { useVoiceStore: create(() => ({ connectedChannelId: null as string | null, ...voice })) };
});

import { useVoiceStore } from "@/stores/voice/index.js";
import { useKeybindsStore } from "@/stores/keybinds.js";
import { listenForKeybinds } from "@/hooks/useKeybindListener.js";

function bind(action: KeybindAction, key: string) {
  useKeybindsStore.getState().setKeybind(action, key, key);
}

const key = (type: "keydown" | "keyup", code: string, init: KeyboardEventInit = {}) =>
  window.dispatchEvent(new KeyboardEvent(type, { code, cancelable: true, ...init }));
const mouse = (type: "mousedown" | "mouseup" | "contextmenu", button: number) => {
  const event = new MouseEvent(type, { button, cancelable: true });
  window.dispatchEvent(event);
  return event;
};

let stop: () => void;

beforeEach(() => {
  vi.clearAllMocks();
  // The native hold-key hook can't start, so the window's listeners handle hold keys too.
  vi.mocked(invoke).mockRejectedValue(new Error("no global hook"));
  useKeybindsStore.setState({
    recording: null,
    keybinds: (["push-to-talk", "push-to-mute", "toggle-mute", "toggle-deafen"] as const)
      .map((action) => ({ action, key: null, label: null })),
  });
  useVoiceStore.setState({ connectedChannelId: "vc" });
  stop = listenForKeybinds();
});

afterEach(() => stop());

describe("keybinds", () => {
  it("push-to-talk unmutes while held", () => {
    bind("push-to-talk", "KeyV");
    key("keydown", "KeyV");
    expect(voice.setMuted).toHaveBeenLastCalledWith(false, true);
    key("keyup", "KeyV");
    expect(voice.setMuted).toHaveBeenLastCalledWith(true, true);
  });

  it("push-to-mute mutes while a mouse button is held", () => {
    bind("push-to-mute", "Mouse3");
    mouse("mousedown", 3);
    expect(voice.setMuted).toHaveBeenLastCalledWith(true, true);
    mouse("mouseup", 3);
    expect(voice.setMuted).toHaveBeenLastCalledWith(false, true);
  });

  it("toggles mute and deafen", () => {
    bind("toggle-mute", "KeyM");
    bind("toggle-deafen", "KeyD");
    key("keydown", "KeyM");
    key("keydown", "KeyD");
    expect(voice.toggleMute).toHaveBeenCalledTimes(1);
    expect(voice.toggleDeafen).toHaveBeenCalledTimes(1);
  });

  it("does nothing outside voice, in text fields, or on key repeat", () => {
    bind("toggle-mute", "KeyM");
    key("keydown", "KeyM", { repeat: true });

    const input = document.createElement("input");
    document.body.appendChild(input);
    input.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyM", bubbles: true }));
    input.remove();

    useVoiceStore.setState({ connectedChannelId: null });
    key("keydown", "KeyM");
    expect(voice.toggleMute).not.toHaveBeenCalled();
  });

  it("releases held keys when the window loses focus", () => {
    bind("push-to-talk", "KeyV");
    key("keydown", "KeyV");
    window.dispatchEvent(new Event("blur"));
    expect(voice.setMuted).toHaveBeenLastCalledWith(true, true);

    voice.setMuted.mockClear();
    key("keyup", "KeyV");
    expect(voice.setMuted).not.toHaveBeenCalled();
  });

  it("records the next key or button as the keybind", () => {
    useKeybindsStore.getState().startRecording("toggle-mute");
    key("keydown", "KeyK");
    expect(useKeybindsStore.getState().keybinds.find((kb) => kb.action === "toggle-mute"))
      .toMatchObject({ key: "KeyK", label: "K" });
    expect(voice.toggleMute).not.toHaveBeenCalled();

    useKeybindsStore.getState().startRecording("toggle-deafen");
    mouse("mousedown", 1);
    expect(useKeybindsStore.getState().keybinds.find((kb) => kb.action === "toggle-deafen"))
      .toMatchObject({ key: "Mouse1", label: "Mouse 3" });
  });

  it("cancels recording on Escape", () => {
    useKeybindsStore.getState().startRecording("push-to-talk");
    key("keydown", "Escape");
    expect(useKeybindsStore.getState().recording).toBeNull();
    expect(useKeybindsStore.getState().keybinds[0].key).toBeNull();
  });

  it("keeps the context menu closed when right click is a keybind", () => {
    expect(mouse("contextmenu", 2).defaultPrevented).toBe(false);
    bind("push-to-talk", "Mouse2");
    expect(mouse("contextmenu", 2).defaultPrevented).toBe(true);
  });

  it("stops listening after cleanup", () => {
    bind("toggle-mute", "KeyM");
    stop();
    key("keydown", "KeyM");
    expect(voice.toggleMute).not.toHaveBeenCalled();
    stop = () => {};
  });
});
