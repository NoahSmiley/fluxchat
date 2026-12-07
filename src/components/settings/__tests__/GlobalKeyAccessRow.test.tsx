import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { useKeybindsStore, type KeybindAction } from "@/stores/keybinds.js";
import { render, setupRender } from "@/test/render.js";
import { GlobalKeyAccessRow } from "../GlobalKeyAccessRow.js";

setupRender();

const bind = (action: KeybindAction, key: string) => useKeybindsStore.getState().setKeybind(action, key, key);
const button = () => [...document.querySelectorAll("button")].find((b) => b.textContent === "Open System Settings");

beforeEach(() => {
  vi.clearAllMocks();
  useKeybindsStore.setState({
    recording: null,
    inputMonitoring: null,
    keybinds: (["push-to-talk", "push-to-mute", "toggle-mute", "toggle-deafen"] as const)
      .map((action) => ({ action, key: null, label: null })),
  });
});

describe("push-to-talk in other apps, in Settings", () => {
  it("says why the key works only in Flux while Input Monitoring is missing, and opens the place to allow it", async () => {
    bind("push-to-talk", "KeyV");
    useKeybindsStore.setState({ inputMonitoring: false });
    render(<GlobalKeyAccessRow />);
    expect(document.body.textContent).toContain("Push to talk in other apps");
    expect(document.body.textContent).toContain(
      "Flux needs Input Monitoring to hear your push-to-talk key while another app is in front.",
    );
    await act(async () => button()!.click());
    expect(invoke).toHaveBeenCalledWith("open_global_key_settings");
  });

  it("names push-to-mute when that is the key", () => {
    bind("push-to-mute", "Mouse3");
    useKeybindsStore.setState({ inputMonitoring: false });
    render(<GlobalKeyAccessRow />);
    expect(document.body.textContent).toContain("Push to mute in other apps");
  });

  it("says nothing when allowed, not yet known (or not macOS), or with no hold key bound", () => {
    bind("toggle-mute", "KeyM");
    useKeybindsStore.setState({ inputMonitoring: false });
    render(<GlobalKeyAccessRow />);
    expect(button()).toBeUndefined();
    act(() => bind("push-to-talk", "KeyV"));
    expect(button()).toBeDefined();
    for (const inputMonitoring of [true, null]) {
      act(() => useKeybindsStore.setState({ inputMonitoring }));
      expect(button()).toBeUndefined();
    }
  });
});
