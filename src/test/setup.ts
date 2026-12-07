import { vi } from "vitest";

// Flux runs only in the desktop app's webview; these stand in for its bridge.
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => undefined),
  // As Tauri forms a custom scheme's address on macOS and Linux.
  convertFileSrc: vi.fn((path: string, protocol = "asset") => `${protocol}://localhost/${encodeURIComponent(path)}`),
  // A channel a page hands a command; a test delivers a message by calling its `onmessage`.
  Channel: class {
    onmessage: (message: unknown) => void = () => {};
  },
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
  emit: vi.fn(async () => {}),
}));

vi.mock("@tauri-apps/plugin-process", () => ({
  relaunch: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-shell", () => ({
  open: vi.fn(),
}));

// jsdom has no Web Audio; the notification and voice sounds only need these nodes to exist.
if (typeof globalThis.AudioContext === "undefined") {
  const param = { value: 0, setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} };
  const node = { connect() {}, start() {}, stop() {} };
  Object.defineProperty(globalThis, "AudioContext", {
    value: class {
      destination = {};
      currentTime = 0;
      createOscillator() {
        return { ...node, type: "", frequency: { ...param } };
      }
      createGain() {
        return { ...node, gain: { ...param } };
      }
      close() {}
    },
    configurable: true,
  });
}
