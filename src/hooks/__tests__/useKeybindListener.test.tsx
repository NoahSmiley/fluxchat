import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Room } from "livekit-client";

vi.mock("@/lib/ws.js", () => ({ gateway: { on: vi.fn(), onConnect: vi.fn(), send: vi.fn() } }));

import { useVoiceStore } from "@/stores/voice/index.js";
import { useKeybindsStore } from "@/stores/keybinds.js";
import { useKeybindListener } from "../useKeybindListener.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Listener() {
  useKeybindListener();
  return null;
}

const voiceInitial = useVoiceStore.getState();
const makeActions = () => ({
  setMuted: vi.fn((_muted: boolean, _silent?: boolean) => {}),
  toggleMute: vi.fn(() => {}),
});
let root: Root;
let setMuted: ReturnType<typeof makeActions>["setMuted"];
let toggleMute: ReturnType<typeof makeActions>["toggleMute"];

const key = (type: "keydown" | "keyup", code: string, target: EventTarget = window) =>
  target.dispatchEvent(new KeyboardEvent(type, { code, bubbles: true, cancelable: true }));

beforeEach(() => {
  ({ setMuted, toggleMute } = makeActions());
  useVoiceStore.setState({ ...voiceInitial, room: {} as Room, setMuted, toggleMute }, true);
  useKeybindsStore.setState({ recording: null });
  for (const action of ["push-to-talk", "push-to-mute", "toggle-mute", "toggle-deafen"] as const) {
    useKeybindsStore.getState().clearKeybind(action);
  }
  root = createRoot(document.createElement("div"));
  act(() => root.render(<Listener />));
});

afterEach(() => {
  act(() => root.unmount());
});

describe("useKeybindListener", () => {
  it("unmutes while push-to-talk is held", () => {
    useKeybindsStore.getState().setKeybind("push-to-talk", "KeyV", "V");
    key("keydown", "KeyV");
    expect(setMuted).toHaveBeenLastCalledWith(false, true);
    key("keyup", "KeyV");
    expect(setMuted).toHaveBeenLastCalledWith(true, true);
  });

  it("toggles mute on a toggle binding", () => {
    useKeybindsStore.getState().setKeybind("toggle-mute", "KeyM", "M");
    key("keydown", "KeyM");
    key("keyup", "KeyM");
    expect(toggleMute).toHaveBeenCalledTimes(1);
    expect(setMuted).not.toHaveBeenCalled();
  });

  it("supports mouse buttons", () => {
    useKeybindsStore.getState().setKeybind("push-to-talk", "Mouse3", "Mouse 4");
    window.dispatchEvent(new MouseEvent("mousedown", { button: 3 }));
    window.dispatchEvent(new MouseEvent("mouseup", { button: 3 }));
    expect(setMuted.mock.calls).toEqual([[false, true], [true, true]]);
  });

  it("releases a held key when the window loses focus", () => {
    useKeybindsStore.getState().setKeybind("push-to-talk", "KeyV", "V");
    key("keydown", "KeyV");
    window.dispatchEvent(new Event("blur"));
    expect(setMuted).toHaveBeenLastCalledWith(true, true);
  });

  it("ignores typing in text inputs and keys outside voice", () => {
    useKeybindsStore.getState().setKeybind("toggle-mute", "KeyM", "M");
    const input = document.body.appendChild(document.createElement("input"));
    key("keydown", "KeyM", input);
    input.remove();
    useVoiceStore.setState({ room: null });
    key("keydown", "KeyM");
    expect(toggleMute).not.toHaveBeenCalled();
  });

  it("records the next key for a binding", () => {
    useKeybindsStore.getState().startRecording("toggle-deafen");
    key("keydown", "KeyD");
    expect(useKeybindsStore.getState().keybinds.find((kb) => kb.action === "toggle-deafen")?.key).toBe("KeyD");
    expect(useKeybindsStore.getState().recording).toBeNull();
  });
});
