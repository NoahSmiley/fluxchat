import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { KeybindAction } from "@/stores/keybinds.js";

const voice = vi.hoisted(() => ({ holdKey: vi.fn(), toggleMute: vi.fn(), toggleDeafen: vi.fn() }));

vi.mock("@/stores/voice/index.js", async () => {
  const { create } = await import("zustand");
  return {
    useVoiceStore: create(() => ({
      connectedChannelId: null as string | null,
      audioSettings: { pushToTalk: true },
      ...voice,
    })),
  };
});

import { useVoiceStore } from "@/stores/voice/index.js";
import { useKeybindsStore } from "@/stores/keybinds.js";
import { listenForKeybinds } from "@/hooks/useKeybindListener.js";

function bind(action: KeybindAction, key: string) {
  useKeybindsStore.getState().setKeybind(action, key, key);
}

const keyEvent = (type: "keydown" | "keyup", code: string, init: KeyboardEventInit = {}) =>
  new KeyboardEvent(type, { code, cancelable: true, bubbles: true, ...init });
const key = (type: "keydown" | "keyup", code: string, init: KeyboardEventInit = {}) => {
  const event = keyEvent(type, code, init);
  window.dispatchEvent(event);
  return event;
};
const mouse = (type: "mousedown" | "mouseup" | "contextmenu", button: number) => {
  const event = new MouseEvent(type, { button, cancelable: true });
  window.dispatchEvent(event);
  return event;
};
const setPushToTalk = (pushToTalk: boolean) => useVoiceStore.setState({ audioSettings: { pushToTalk } } as never);

/** A text field with the focus, as the composer usually has. */
function inComposer(type: "keydown" | "keyup", code: string, init: KeyboardEventInit = {}) {
  const input = document.createElement("textarea");
  document.body.appendChild(input);
  const event = keyEvent(type, code, init);
  input.dispatchEvent(event);
  input.remove();
  return event;
}

let stop: () => void;

beforeEach(() => {
  vi.clearAllMocks();
  // The native hold-key hook can't start.
  vi.mocked(invoke).mockRejectedValue(new Error("no global hook"));
  useKeybindsStore.setState({
    recording: null,
    recordingError: null,
    keybinds: (["push-to-talk", "push-to-mute", "toggle-mute", "toggle-deafen"] as const)
      .map((action) => ({ action, key: null, label: null })),
  });
  useVoiceStore.setState({ connectedChannelId: "vc" });
  setPushToTalk(true);
  stop = listenForKeybinds();
});

afterEach(() => stop());

describe("keybinds", () => {
  it("push to talk holds its own key in the engine while held, never the mute", () => {
    bind("push-to-talk", "Backquote");
    key("keydown", "Backquote");
    expect(voice.holdKey).toHaveBeenLastCalledWith("talk", true);
    key("keyup", "Backquote");
    expect(voice.holdKey).toHaveBeenLastCalledWith("talk", false);
    expect(voice.toggleMute).not.toHaveBeenCalled();
  });

  it("works in the composer, where the key doesn't type, repeats included", () => {
    bind("push-to-talk", "Backquote");
    const down = inComposer("keydown", "Backquote");
    expect(down.defaultPrevented).toBe(true);
    expect(voice.holdKey).toHaveBeenLastCalledWith("talk", true);
    const repeat = inComposer("keydown", "Backquote", { repeat: true });
    expect(repeat.defaultPrevented).toBe(true);
    expect(voice.holdKey).toHaveBeenCalledTimes(1);
    inComposer("keyup", "Backquote");
    expect(voice.holdKey).toHaveBeenLastCalledWith("talk", false);
  });

  it("leaves the key alone while push to talk is off: it types, and holds nothing", () => {
    bind("push-to-talk", "Backquote");
    setPushToTalk(false);
    const down = inComposer("keydown", "Backquote");
    expect(down.defaultPrevented).toBe(false);
    key("keydown", "Backquote");
    expect(voice.holdKey).not.toHaveBeenCalled();
  });

  it("lets go of a key held as push to talk is turned off", () => {
    bind("push-to-talk", "Backquote");
    key("keydown", "Backquote");
    setPushToTalk(false);
    expect(voice.holdKey).toHaveBeenLastCalledWith("talk", false);
  });

  it("push to mute holds its own key while a mouse button is held", () => {
    bind("push-to-mute", "Mouse3");
    mouse("mousedown", 3);
    expect(voice.holdKey).toHaveBeenLastCalledWith("mute", true);
    mouse("mouseup", 3);
    expect(voice.holdKey).toHaveBeenLastCalledWith("mute", false);
  });

  it("toggles mute and deafen, but not from a text field or on key repeat", () => {
    bind("toggle-mute", "KeyM");
    bind("toggle-deafen", "KeyD");
    key("keydown", "KeyM");
    key("keydown", "KeyD");
    expect(voice.toggleMute).toHaveBeenCalledTimes(1);
    expect(voice.toggleDeafen).toHaveBeenCalledTimes(1);
    key("keydown", "KeyM", { repeat: true });
    expect(inComposer("keydown", "KeyM").defaultPrevented).toBe(false);
    expect(voice.toggleMute).toHaveBeenCalledTimes(1);
  });

  it("does nothing outside voice", () => {
    bind("toggle-mute", "KeyM");
    bind("push-to-talk", "Backquote");
    useVoiceStore.setState({ connectedChannelId: null });
    key("keydown", "KeyM");
    expect(inComposer("keydown", "Backquote").defaultPrevented).toBe(false);
    expect(voice.toggleMute).not.toHaveBeenCalled();
    expect(voice.holdKey).not.toHaveBeenCalled();
  });

  it("lets go of held keys when the window loses focus, once", () => {
    bind("push-to-talk", "Backquote");
    key("keydown", "Backquote");
    window.dispatchEvent(new Event("blur"));
    expect(voice.holdKey).toHaveBeenLastCalledWith("talk", false);
    voice.holdKey.mockClear();
    key("keyup", "Backquote");
    expect(voice.holdKey).not.toHaveBeenCalled();
  });

  it("lets go of a held key when the keybinds change", () => {
    bind("push-to-talk", "Backquote");
    key("keydown", "Backquote");
    bind("push-to-talk", "KeyV");
    expect(voice.holdKey).toHaveBeenLastCalledWith("talk", false);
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

describe("recording a keybind", () => {
  const entry = (action: KeybindAction) => useKeybindsStore.getState().keybinds.find((kb) => kb.action === action);

  it("records the next key or button, by position, with a readable name", () => {
    useKeybindsStore.getState().startRecording("toggle-mute");
    key("keydown", "KeyK");
    expect(entry("toggle-mute")).toMatchObject({ key: "KeyK", label: "K" });
    expect(voice.toggleMute).not.toHaveBeenCalled();

    useKeybindsStore.getState().startRecording("push-to-talk");
    key("keydown", "Backquote");
    expect(entry("push-to-talk")).toMatchObject({ key: "Backquote", label: "`" });

    useKeybindsStore.getState().startRecording("toggle-deafen");
    mouse("mousedown", 1);
    expect(entry("toggle-deafen")).toMatchObject({ key: "Mouse1", label: "Mouse 3" });
  });

  // Typing ~ is Shift and the ` key: the key is `, not Shift.
  it("takes the key pressed with Shift held, not Shift", () => {
    useKeybindsStore.getState().startRecording("push-to-talk");
    key("keydown", "ShiftLeft");
    expect(useKeybindsStore.getState().recording).toBe("push-to-talk");
    key("keydown", "Backquote", { shiftKey: true });
    key("keyup", "Backquote", { shiftKey: true });
    key("keyup", "ShiftLeft");
    expect(entry("push-to-talk")).toMatchObject({ key: "Backquote", label: "`" });
  });

  it("takes a modifier on its own once it's let go", () => {
    useKeybindsStore.getState().startRecording("push-to-talk");
    key("keydown", "AltLeft");
    key("keydown", "AltLeft", { repeat: true });
    expect(entry("push-to-talk")?.key).toBeNull();
    key("keyup", "AltLeft");
    expect(entry("push-to-talk")).toMatchObject({ key: "AltLeft", label: "Left Alt" });
    expect(useKeybindsStore.getState().recording).toBeNull();
  });

  // A mouse's sixth or tenth button reaches apps only as what its software sends.
  it("says when a button can't be bound, and keeps recording", () => {
    useKeybindsStore.getState().startRecording("push-to-talk");
    mouse("mousedown", 5);
    expect(useKeybindsStore.getState().recordingError).toMatch(/five mouse buttons/);
    expect(useKeybindsStore.getState().recording).toBe("push-to-talk");
    key("keydown", "Unidentified");
    expect(useKeybindsStore.getState().recordingError).toMatch(/can't tell which key/);
    key("keydown", "F13");
    expect(entry("push-to-talk")).toMatchObject({ key: "F13" });
    expect(useKeybindsStore.getState().recordingError).toBeNull();
  });

  it("cancels on Escape", () => {
    useKeybindsStore.getState().startRecording("push-to-talk");
    key("keydown", "Escape");
    expect(useKeybindsStore.getState().recording).toBeNull();
    expect(entry("push-to-talk")?.key).toBeNull();
  });
});

describe("the global hold-key hook (Windows)", () => {
  type KeyChannel = { onmessage: (message: unknown) => void };
  /** The channel the page handed the shell with the hook's latest start. */
  const lastChannel = () => {
    const starts = vi.mocked(invoke).mock.calls.filter(([command]) => command === "start_global_key_listen");
    return (starts[starts.length - 1]?.[1] as { onKey?: KeyChannel } | undefined)?.onKey;
  };
  const starts = () => vi.mocked(invoke).mock.calls.filter(([command]) => command === "start_global_key_listen");

  beforeEach(() => {
    stop();
    // The hook starts.
    vi.mocked(invoke).mockResolvedValue(undefined);
    stop = listenForKeybinds();
  });

  it("starts for push to talk only while it is on, and for the key in force", async () => {
    bind("push-to-talk", "Backquote");
    await vi.waitFor(() => expect(starts().slice(-1)[0]?.[1]).toMatchObject({ keyCode: "Backquote", action: "push-to-talk" }));
    bind("push-to-mute", "Mouse4");
    setPushToTalk(false);
    await vi.waitFor(() => expect(starts().slice(-1)[0]?.[1]).toMatchObject({ keyCode: "Mouse4", action: "push-to-mute" }));
  });

  // The shell has applied each press it reports: the page only logs it, so one press never
  // reaches the engine twice.
  it("never passes the hook's reports on to the engine", async () => {
    bind("push-to-talk", "Backquote");
    await vi.waitFor(() => expect(lastChannel()).toBeDefined());
    lastChannel()!.onmessage({ down: true });
    lastChannel()!.onmessage({ down: false });
    expect(voice.holdKey).not.toHaveBeenCalled();
    // No app event is listened to either: one any page or frame allowed to emit events sends
    // can't reach push to talk.
    expect(listen).not.toHaveBeenCalled();
  });

  // The key did nothing anywhere on a friend's Windows PC: the hook was running, so the window
  // skipped the key, and the hook never heard it. Now the window's presses hold the key
  // themselves, focused, whatever the hook does.
  it("still works while Flux is in front when the hook never hears the key", async () => {
    bind("push-to-talk", "Backquote");
    await vi.waitFor(() => expect(lastChannel()).toBeDefined());
    const typed = inComposer("keydown", "Backquote");
    expect(typed.defaultPrevented).toBe(true);
    expect(voice.holdKey).toHaveBeenLastCalledWith("talk", true);
    inComposer("keyup", "Backquote");
    expect(voice.holdKey).toHaveBeenLastCalledWith("talk", false);
    expect(voice.holdKey).toHaveBeenCalledTimes(2);
  });

  it("lets go of the window's hold when focus leaves, the hook keeping its own", async () => {
    bind("push-to-talk", "Backquote");
    await vi.waitFor(() => expect(lastChannel()).toBeDefined());
    key("keydown", "Backquote");
    window.dispatchEvent(new Event("blur"));
    expect(voice.holdKey).toHaveBeenLastCalledWith("talk", false);
  });

  it("asks for no permission, which Windows' hook doesn't need", async () => {
    bind("push-to-talk", "Backquote");
    await vi.waitFor(() => expect(lastChannel()).toBeDefined());
    window.dispatchEvent(new Event("focus"));
    expect(vi.mocked(invoke).mock.calls.filter(([command]) => command === "global_key_access")).toEqual([]);
  });

  it("stops the hook once the page stops listening", async () => {
    bind("push-to-talk", "Backquote");
    await vi.waitFor(() => expect(lastChannel()).toBeDefined());
    stop();
    stop = () => {};
    expect(invoke).toHaveBeenCalledWith("stop_global_key_listen");
  });
});
