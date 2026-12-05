import { describe, it, expect, beforeEach } from "vitest";
import { useKeybindsStore } from "@/stores/keybinds.js";

describe("useKeybindsStore", () => {
  beforeEach(() => {
    useKeybindsStore.setState({
      keybinds: [
        { action: "push-to-talk", key: null, label: null },
        { action: "push-to-mute", key: null, label: null },
        { action: "toggle-mute", key: null, label: null },
        { action: "toggle-deafen", key: null, label: null },
      ],
      recording: null,
    });
  });

  it("setKeybind updates the correct keybind and clears recording", () => {
    useKeybindsStore.setState({ recording: "push-to-talk" });

    useKeybindsStore.getState().setKeybind("push-to-talk", "KeyV", "V");

    const state = useKeybindsStore.getState();
    const ptt = state.keybinds.find((kb) => kb.action === "push-to-talk");
    expect(ptt?.key).toBe("KeyV");
    expect(ptt?.label).toBe("V");
    expect(state.recording).toBeNull();
  });

  it("setKeybind only changes the targeted action, others remain unchanged", () => {
    useKeybindsStore.getState().setKeybind("push-to-talk", "Space", "Space");

    const state = useKeybindsStore.getState();
    const ptt = state.keybinds.find((kb) => kb.action === "push-to-talk");
    expect(ptt?.key).toBe("Space");
    expect(ptt?.label).toBe("Space");

    const others = state.keybinds.filter((kb) => kb.action !== "push-to-talk");
    for (const kb of others) {
      expect(kb.key).toBeNull();
      expect(kb.label).toBeNull();
    }
  });

  it("clearKeybind only clears the targeted action", () => {
    useKeybindsStore.getState().setKeybind("push-to-talk", "KeyV", "V");
    useKeybindsStore.getState().setKeybind("toggle-mute", "KeyM", "M");

    useKeybindsStore.getState().clearKeybind("push-to-talk");

    const state = useKeybindsStore.getState();
    const ptt = state.keybinds.find((kb) => kb.action === "push-to-talk");
    expect(ptt?.key).toBeNull();
    expect(ptt?.label).toBeNull();

    const mute = state.keybinds.find((kb) => kb.action === "toggle-mute");
    expect(mute?.key).toBe("KeyM");
    expect(mute?.label).toBe("M");
  });
});
