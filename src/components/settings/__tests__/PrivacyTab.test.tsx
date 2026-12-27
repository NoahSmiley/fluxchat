import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useCryptoStore } from "@/stores/crypto.js";
import { render, setupRender } from "@/test/render.js";
import { PrivacyTab } from "../PrivacyTab.js";

setupRender();

const initial = useCryptoStore.getState();
const button = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === label);
const text = () => document.body.textContent ?? "";
/** Renders the tab, and lets its list of computers come in. */
const show = () => act(async () => render(<PrivacyTab />));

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
    const openChange = vi.fn();
    useCryptoStore.setState({ mode: "ready", alert: null, serverBehind: true, lostRemoval: null, openRestore, openChange });
    await show();
    await act(async () => button("Put mine back")!.click());
    expect(openRestore).toHaveBeenCalled();
    act(() => useCryptoStore.setState({ lostRemoval: { id: "d-old", name: "Old laptop" } }));
    expect(button("Put mine back")).toBeUndefined();
    await act(async () => button("Remove Old laptop again")!.click());
    expect(openChange).toHaveBeenCalledWith({ kind: "remove", deviceId: "d-old", deviceName: "Old laptop" });
  });

  it("on a ready computer, lets a new computer open the messages after the password changed elsewhere: the password moves the keys", async () => {
    const enterPassword = vi.fn(async () => null);
    useCryptoStore.setState({ mode: "ready", alert: null, enterPassword });
    await show();
    expect(text()).toContain("Let a new computer open your messages");
    expect(text()).toContain("After your password changes on another computer or is reset, a new computer can't open your messages until you enter the new password on a computer that has them.");
    await act(async () => button("Enter password")!.click());
    const input = document.querySelector<HTMLInputElement>('[role="dialog"] input[aria-label="Password"]')!;
    act(() => type(input, "correct horse battery staple"));
    await act(async () => button("Continue")!.click());
    expect(enterPassword).toHaveBeenCalledWith("correct horse battery staple");
    expect(document.querySelector('[role="dialog"] input[aria-label="Password"]')).toBeNull();
    expect(text()).toContain("Done. A new computer opens your messages when you sign in on it with your password.");
  });

  it("says what was wrong with the password, and keeps the dialog open", async () => {
    const enterPassword = vi.fn(async () => "That password isn't right.");
    useCryptoStore.setState({ mode: "ready", alert: null, enterPassword });
    await show();
    await act(async () => button("Enter password")!.click());
    const input = document.querySelector<HTMLInputElement>('[role="dialog"] input[aria-label="Password"]')!;
    act(() => type(input, "not it at all"));
    await act(async () => button("Continue")!.click());
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("That password isn't right.");
    expect(document.querySelector('[role="dialog"] input[aria-label="Password"]')).not.toBeNull();
  });

  it("a computer still on a recovery key: the password finishes moving, right here", async () => {
    const enterPassword = vi.fn(async () => null);
    useCryptoStore.setState({ mode: "ready", onRecoveryKey: true, enterPassword });
    await show();
    expect(text()).toContain("Flux now opens your messages with your password. Enter it once on this computer to finish moving.");
    // One way in, not two.
    expect(text()).not.toContain("Let a new computer open your messages");
    act(() => type(document.querySelector<HTMLInputElement>('input[aria-label="Password"]')!, "correct horse battery staple"));
    await act(async () => button("Continue")!.click());
    expect(enterPassword).toHaveBeenCalledWith("correct horse battery staple");
  });

  it("after the password changed elsewhere: the new password, right here, and why it matters on this computer", async () => {
    const enterPassword = vi.fn(async () => null);
    useCryptoStore.setState({ mode: "ready", passwordChanged: true, enterPassword });
    await show();
    expect(text()).toContain("Your password changed (on another computer, or with a code from an admin). Enter the new one here: this computer has your messages");
    expect(text()).toContain("Until then, don't reinstall Flux or clear its data on this computer.");
    // One way in, not two.
    expect(text()).not.toContain("Let a new computer open your messages");
    act(() => type(document.querySelector<HTMLInputElement>('input[aria-label="Password"]')!, "correct horse battery staple"));
    await act(async () => button("Continue")!.click());
    expect(enterPassword).toHaveBeenCalledWith("correct horse battery staple");
  });

  it.each(["ready", "unset", "locked"] as const)("has no recovery key and no linking left (%s)", async (mode) => {
    useCryptoStore.setState({ mode });
    await show();
    expect(text()).not.toMatch(/recovery key|Add a computer|Link/);
  });

  it("removing a computer opens its confirmation, which takes the password", async () => {
    const openChange = vi.fn();
    useCryptoStore.setState({
      mode: "ready", openChange,
      devices: async () => [
        { id: "d-here", name: "This Mac", platform: "macOS", current: true, lastSeen: null, publicKey: "", signingKey: "", proof: "", addedAt: "", fingerprint: null },
        { id: "d-old", name: "Old laptop", platform: "Windows", current: false, lastSeen: null, publicKey: "", signingKey: "", proof: "", addedAt: "", fingerprint: null },
      ] as never,
    });
    await show();
    await act(async () => button("Remove")!.click());
    expect(openChange).toHaveBeenCalledWith({ kind: "remove", deviceId: "d-old", deviceName: "Old laptop" });
  });

  it("locked: the password unlocks; once it didn't open the keys, starting over is offered", async () => {
    const enterPassword = vi.fn(async () => null);
    const openChange = vi.fn();
    useCryptoStore.setState({ mode: "locked", enterPassword, openChange });
    await show();
    expect(button("Start over")).toBeUndefined();
    act(() => type(document.querySelector<HTMLInputElement>('input[aria-label="Password"]')!, "correct horse battery staple"));
    await act(async () => button("Unlock")!.click());
    expect(enterPassword).toHaveBeenCalledWith("correct horse battery staple");
    act(() => useCryptoStore.setState({ stuck: true }));
    expect(text()).toContain("open Flux there and enter your password when it asks (or in Settings, Privacy)");
    await act(async () => button("Start over")!.click());
    expect(openChange).toHaveBeenCalledWith({ kind: "start-over" });
  });
});
