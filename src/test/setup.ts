import { vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-process", () => ({
  exit: vi.fn(),
  relaunch: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-shell", () => ({
  Command: { create: vi.fn() },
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
