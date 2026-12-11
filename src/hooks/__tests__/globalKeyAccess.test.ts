import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { KeybindAction } from "@/stores/keybinds.js";

// On macOS: the hold key needs Input Monitoring to be heard while another app is in front.
vi.mock("@/components/ui/shortcut.js", async (original) => ({
  ...(await original<typeof import("@/components/ui/shortcut.js")>()),
  isMac: true,
}));

const voice = vi.hoisted(() => ({ holdKey: vi.fn(), globalHold: vi.fn(), toggleMute: vi.fn(), toggleDeafen: vi.fn() }));

vi.mock("@/stores/voice/index.js", async () => {
  const { create } = await import("zustand");
  return { useVoiceStore: create(() => ({ connectedChannelId: null as string | null, audioSettings: { pushToTalk: true }, ...voice })) };
});

import { useVoiceStore } from "@/stores/voice/index.js";
import { useKeybindsStore } from "@/stores/keybinds.js";
import { listenForKeybinds } from "@/hooks/useKeybindListener.js";

/** What macOS says: Flux may (true) or may not (false) listen. */
let access = false;
const flush = () => new Promise((r) => setTimeout(r, 0));
const calls = (command: string) => vi.mocked(invoke).mock.calls.filter(([c]) => c === command).map(([, args]) => args);
const bind = (action: KeybindAction, key: string) => useKeybindsStore.getState().setKeybind(action, key, key);

let stop: () => void = () => {};

beforeEach(() => {
  vi.clearAllMocks();
  access = false;
  vi.mocked(invoke).mockImplementation(async (command: string) => {
    if (command === "global_key_access") return access;
    if (command === "start_global_key_listen" && !access) throw new Error("Flux needs Input Monitoring");
    return undefined;
  });
  useKeybindsStore.setState({
    recording: null,
    inputMonitoring: null,
    keybinds: (["push-to-talk", "push-to-mute", "toggle-mute", "toggle-deafen"] as const)
      .map((action) => ({ action, key: null, label: null })),
  });
  useVoiceStore.setState({ connectedChannelId: "vc" });
});

afterEach(() => stop());

describe("push-to-talk in other apps on macOS", () => {
  /** The times macOS was asked (not only looked at). */
  const asks = () => calls("global_key_access").filter((args) => (args as { request: boolean }).request);

  it("asks for Input Monitoring only when push-to-talk is turned on", async () => {
    stop = listenForKeybinds();
    bind("toggle-mute", "KeyM");
    await flush();
    // A toggle alone only looks whether the hook may hear it: never an ask.
    expect(asks()).toEqual([]);

    bind("push-to-talk", "KeyV");
    await flush();
    expect(asks()).toEqual([{ request: true }]);
    expect(useKeybindsStore.getState().inputMonitoring).toBe(false);
    // Bound again to the same key, or another keybind changing: no new ask.
    bind("push-to-talk", "KeyV");
    bind("toggle-deafen", "KeyD");
    await flush();
    expect(asks()).toEqual([{ request: true }]);
  });

  it("hears the toggles in other apps too once Flux is allowed, without asking for it", async () => {
    access = true;
    bind("toggle-mute", "KeyM");
    stop = listenForKeybinds();
    await flush();
    await flush();
    expect(asks()).toEqual([]);
    expect(calls("start_global_key_listen").slice(-1)[0]).toMatchObject({ bindings: [{ keyCode: "KeyM", action: "toggle-mute" }] });
  });

  it("only looks when push-to-talk was already bound", async () => {
    bind("push-to-mute", "Mouse3");
    stop = listenForKeybinds();
    await flush();
    expect(calls("global_key_access")).toEqual([{ request: false }]);
    expect(useKeybindsStore.getState().inputMonitoring).toBe(false);
  });

  it("starts the hook once Flux is allowed, back from System Settings", async () => {
    bind("push-to-talk", "KeyV");
    stop = listenForKeybinds();
    await flush();
    expect(useKeybindsStore.getState().inputMonitoring).toBe(false);
    const starts = calls("start_global_key_listen").length;

    access = true;
    window.dispatchEvent(new Event("focus"));
    await flush();
    await flush();
    expect(useKeybindsStore.getState().inputMonitoring).toBe(true);
    expect(calls("start_global_key_listen").length).toBe(starts + 1);
    expect(calls("start_global_key_listen").slice(-1)[0]).toMatchObject({ bindings: [{ keyCode: "KeyV", action: "push-to-talk" }] });

    // Allowed already: coming back to the window asks nothing more.
    const looks = calls("global_key_access").length;
    window.dispatchEvent(new Event("focus"));
    await flush();
    expect(calls("global_key_access").length).toBe(looks);
  });
});
