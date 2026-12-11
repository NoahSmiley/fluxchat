import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { KeybindAction } from "@/stores/keybinds.js";

const voice = vi.hoisted(() => ({ holdKey: vi.fn(), globalHold: vi.fn(), toggleMute: vi.fn(), toggleDeafen: vi.fn() }));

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

describe("the global keybind hook (Windows)", () => {
  type KeyChannel = { onmessage: (message: unknown) => void };
  /** The channel the page handed the shell with the hook's latest start. */
  const lastChannel = () => {
    const starts = vi.mocked(invoke).mock.calls.filter(([command]) => command === "start_global_key_listen");
    return (starts[starts.length - 1]?.[1] as { onKey?: KeyChannel } | undefined)?.onKey;
  };
  const starts = () => vi.mocked(invoke).mock.calls.filter(([command]) => command === "start_global_key_listen");
  /** The bindings the hook was last started for. */
  const watched = () => (starts().slice(-1)[0]?.[1] as { bindings?: unknown } | undefined)?.bindings;
  /** Flux in front, or another app. */
  const focused = (front: boolean) => vi.spyOn(document, "hasFocus").mockReturnValue(front);
  /** The shell reports a toggle's press. */
  const hookToggles = (action: "toggle-mute" | "toggle-deafen") => lastChannel()!.onmessage({ action, down: true });

  beforeEach(() => {
    stop();
    // The hook starts.
    vi.mocked(invoke).mockResolvedValue(undefined);
    stop = listenForKeybinds();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("starts for push to talk only while it is on, and for the key in force", async () => {
    bind("push-to-talk", "Backquote");
    await vi.waitFor(() => expect(watched()).toEqual([{ keyCode: "Backquote", action: "push-to-talk" }]));
    bind("push-to-mute", "Mouse4");
    setPushToTalk(false);
    await vi.waitFor(() => expect(watched()).toEqual([{ keyCode: "Mouse4", action: "push-to-mute" }]));
  });

  // Like Discord: every keybind is heard with Flux in the background, not just the hold.
  it("watches all four keybinds at once, the holds first", async () => {
    bind("toggle-mute", "KeyM");
    bind("toggle-deafen", "Mouse3");
    bind("push-to-mute", "KeyB");
    bind("push-to-talk", "Backquote");
    await vi.waitFor(() => expect(watched()).toEqual([
      { keyCode: "Backquote", action: "push-to-talk" },
      { keyCode: "KeyB", action: "push-to-mute" },
      { keyCode: "KeyM", action: "toggle-mute" },
      { keyCode: "Mouse3", action: "toggle-deafen" },
    ]));
  });

  // As in the window: a key bound to a hold and a toggle holds.
  it("leaves a toggle on a hold's key to the hold", async () => {
    bind("push-to-talk", "KeyV");
    bind("toggle-mute", "KeyV");
    bind("toggle-deafen", "KeyD");
    await vi.waitFor(() => expect(watched()).toEqual([
      { keyCode: "KeyV", action: "push-to-talk" },
      { keyCode: "KeyD", action: "toggle-deafen" },
    ]));
  });

  it("watches the new keys as soon as they change in Settings, and stops with none left", async () => {
    bind("toggle-mute", "KeyM");
    await vi.waitFor(() => expect(watched()).toEqual([{ keyCode: "KeyM", action: "toggle-mute" }]));
    useKeybindsStore.getState().startRecording("toggle-mute");
    key("keydown", "KeyN");
    await vi.waitFor(() => expect(watched()).toEqual([{ keyCode: "KeyN", action: "toggle-mute" }]));
    const started = starts().length;
    // A keybind changing to what it was already restarts nothing.
    bind("toggle-mute", "KeyN");
    useKeybindsStore.getState().clearKeybind("toggle-mute");
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("stop_global_key_listen"));
    expect(starts()).toHaveLength(started);
    expect(voice.toggleMute).not.toHaveBeenCalled();
  });

  // The shell has applied each press it reports: the page only shows it, so one press never
  // reaches the engine twice.
  it("never passes the hook's hold reports on to the engine", async () => {
    bind("push-to-talk", "Backquote");
    await vi.waitFor(() => expect(lastChannel()).toBeDefined());
    lastChannel()!.onmessage({ action: "push-to-talk", down: true });
    lastChannel()!.onmessage({ action: "push-to-talk", down: false });
    expect(voice.holdKey).not.toHaveBeenCalled();
    expect(voice.globalHold.mock.calls.slice(-2)).toEqual([["talk", true], ["talk", false]]);
    // No app event is listened to either: one any page or frame allowed to emit events sends
    // can't reach push to talk.
    expect(listen).not.toHaveBeenCalled();
  });

  it("toggles mute and deafen once a press while Flux is in the background", async () => {
    bind("toggle-mute", "KeyM");
    bind("toggle-deafen", "KeyD");
    await vi.waitFor(() => expect(lastChannel()).toBeDefined());
    focused(false);
    hookToggles("toggle-mute");
    expect(voice.toggleMute).toHaveBeenCalledTimes(1);
    hookToggles("toggle-mute");
    expect(voice.toggleMute).toHaveBeenCalledTimes(2);
    hookToggles("toggle-deafen");
    expect(voice.toggleDeafen).toHaveBeenCalledTimes(1);
    // A release toggles nothing; outside voice nothing toggles.
    lastChannel()!.onmessage({ action: "toggle-mute", down: false });
    useVoiceStore.setState({ connectedChannelId: null });
    hookToggles("toggle-mute");
    expect(voice.toggleMute).toHaveBeenCalledTimes(2);
  });

  // Flux in front hears the key twice, by its window and by the hook: the window toggles (and a
  // text field types the key instead), the hook's report of the same press is no second toggle.
  it("toggles once while Flux is in front, the window's press and the hook's report alike", async () => {
    bind("toggle-mute", "KeyM");
    await vi.waitFor(() => expect(lastChannel()).toBeDefined());
    focused(true);
    key("keydown", "KeyM");
    hookToggles("toggle-mute");
    key("keyup", "KeyM");
    expect(voice.toggleMute).toHaveBeenCalledTimes(1);
    inComposer("keydown", "KeyM");
    hookToggles("toggle-mute");
    expect(voice.toggleMute).toHaveBeenCalledTimes(1);
  });

  // The click or key that brings Flux to the front: the hook hears it with another app in front,
  // the window a moment later with Flux in front. One toggle.
  it("toggles once for the press that brings Flux to the front", async () => {
    let now = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    bind("toggle-mute", "Mouse3");
    await vi.waitFor(() => expect(lastChannel()).toBeDefined());
    focused(false);
    hookToggles("toggle-mute");
    focused(true);
    now += 40;
    mouse("mousedown", 3);
    expect(voice.toggleMute).toHaveBeenCalledTimes(1);
    // The next press, a moment later, is a press of its own.
    now += 400;
    mouse("mousedown", 3);
    expect(voice.toggleMute).toHaveBeenCalledTimes(2);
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
