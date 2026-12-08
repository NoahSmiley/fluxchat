import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useCryptoStore } from "@/stores/crypto.js";
import { render, setupRender } from "@/test/render.js";
import { PrivacyTab } from "../PrivacyTab.js";

setupRender();

const initial = useCryptoStore.getState();
const button = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === label);

function type(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

beforeEach(() => {
  useCryptoStore.setState(initial, true);
  useCryptoStore.setState({ devices: async () => [] });
});

describe("Settings, Privacy", () => {
  it("offers Put mine back while the server is behind, and removing again a computer whose removal it lost", async () => {
    const openRestore = vi.fn();
    const openRecovery = vi.fn();
    useCryptoStore.setState({ mode: "ready", alert: null, serverBehind: true, lostRemoval: null, openRestore, openRecovery });
    render(<PrivacyTab />);
    await act(async () => button("Put mine back")!.click());
    expect(openRestore).toHaveBeenCalled();
    act(() => useCryptoStore.setState({ lostRemoval: { id: "d-old", name: "Old laptop" } }));
    expect(button("Put mine back")).toBeUndefined();
    await act(async () => button("Remove Old laptop again")!.click());
    expect(openRecovery).toHaveBeenCalledWith({ kind: "remove", deviceId: "d-old", deviceName: "Old laptop" });
  });

  it("takes a new recovery key any time, after the alert that asked for it was dismissed", async () => {
    const unlock = vi.fn(async () => ({ ok: true as const }));
    useCryptoStore.setState({ mode: "ready", alert: null, unlock });
    render(<PrivacyTab />);
    expect(document.body.textContent).toContain("Started over on another computer?");
    await act(async () => button("Enter recovery key")!.click());
    const input = document.querySelector<HTMLInputElement>('[role="dialog"] input[aria-label="Recovery key"]')!;
    act(() => type(input, "48309-17265-50391-88241-77012-63948-55102-97340"));
    await act(async () => button("Unlock")!.click());
    expect(unlock).toHaveBeenCalledWith("48309-17265-50391-88241-77012-63948-55102-97340");
    expect(document.querySelector('[role="dialog"] input[aria-label="Recovery key"]')).toBeNull();
  });

  it("says what was wrong with a new recovery key, and keeps the dialog open", async () => {
    const unlock = vi.fn(async () => ({ ok: false as const, reason: "older" as const }));
    useCryptoStore.setState({ mode: "ready", alert: null, unlock });
    render(<PrivacyTab />);
    await act(async () => button("Enter recovery key")!.click());
    const input = document.querySelector<HTMLInputElement>('[role="dialog"] input[aria-label="Recovery key"]')!;
    act(() => type(input, "48309-17265-50391-88241-77012-63948-55102-97340"));
    await act(async () => button("Unlock")!.click());
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("That's an older recovery key. Enter the newest one.");
    expect(document.querySelector('[role="dialog"] input[aria-label="Recovery key"]')).not.toBeNull();
  });
});
