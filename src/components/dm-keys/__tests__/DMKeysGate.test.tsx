import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DMChannel } from "@/types/shared.js";
import { useCryptoStore } from "@/stores/crypto.js";
import { render, setupRender } from "@/test/render.js";
import { DMKeysGate } from "../DMKeysGate.js";
import { unlockError } from "../RecoveryKeyField.js";

setupRender();

const dm: DMChannel = { id: "dm-1", otherUser: { id: "u-maya", username: "maya", image: null }, createdAt: "" };
const initial = useCryptoStore.getState();
const button = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === label);
const heading = () => document.querySelector('[role="dialog"] h2')?.textContent;
const flush = () => act(async () => {});

function type(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

beforeEach(() => {
  useCryptoStore.setState(initial, true);
  useCryptoStore.setState({ receiveShares: async () => {} });
});

describe("a conversation's keys around its composer", () => {
  it("after the other person's key changed: compare codes, accept the key, then share the earlier messages", async () => {
    const reshare = vi.fn(async () => {});
    const acknowledge = vi.fn(async () => useCryptoStore.setState({ notices: {} }));
    useCryptoStore.setState({
      mode: "ready",
      notices: { "u-maya": { userId: "u-maya", contact: { keyId: "k2", publicKey: "", setUp: true, seenAt: "" } } },
      safetyCode: async () => "11111 22222 33333 44444 55555 66666",
      acknowledge,
      reshare,
    });
    render(<DMKeysGate dm={dm}><div className="composer-stand-in" /></DMKeysGate>);
    expect(document.querySelector(".dm-keys-notice")?.textContent).toContain("maya's encryption key changed");
    expect(document.querySelector(".composer-stand-in")).not.toBeNull();

    act(() => button("Compare codes")!.click());
    await flush();
    expect(heading()).toBe("Compare codes with maya");
    expect(document.querySelector('[aria-label^="Safety code"]')?.textContent).toBe("11111 22222 3333344444 55555 66666");

    // Accepting the key ends the notice; the dialog goes on to the re-share, which waits for a yes.
    await act(async () => button("The codes match")!.click());
    expect(acknowledge).toHaveBeenCalledWith("u-maya");
    expect(document.querySelector(".dm-keys-notice")).toBeNull();
    expect(heading()).toBe("Share earlier messages?");
    expect(reshare).not.toHaveBeenCalled();
    await act(async () => button("Share")!.click());
    expect(reshare).toHaveBeenCalledWith("dm-1", "u-maya");
    expect(heading()).toBe("Messages shared");
  });

  it("puts the unlock panel in the composer's place while locked, with a clear message for a wrong key", async () => {
    const unlock = vi.fn(async () => ({ ok: false as const, reason: "mismatch" as const }));
    useCryptoStore.setState({ mode: "locked", notices: {}, unlock });
    render(<DMKeysGate dm={dm}><div className="composer-stand-in" /></DMKeysGate>);
    expect(document.querySelector(".composer-stand-in")).toBeNull();
    expect(document.querySelector(".dm-keys-unlock")?.textContent).toContain("Enter your recovery key");

    const input = document.querySelector<HTMLInputElement>('input[aria-label="Recovery key"]')!;
    act(() => type(input, "48309-17265-50391-88241-77012-63948-55102-97340"));
    await act(async () => button("Unlock")!.click());
    expect(unlock).toHaveBeenCalledWith("48309-17265-50391-88241-77012-63948-55102-97340");
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("That recovery key doesn't match. Check each digit and try again.");

    // Unlocked: the composer is back.
    act(() => useCryptoStore.setState({ mode: "ready" }));
    expect(document.querySelector(".composer-stand-in")).not.toBeNull();
  });

  it("says what was wrong with a recovery key", () => {
    expect(unlockError({ ok: true })).toBeNull();
    expect(unlockError({ ok: false, reason: "format" })).toBe("A recovery key is 40 digits.");
    expect(unlockError({ ok: false, reason: "older", replacedAt: "2026-02-11T09:30:00Z" })).toMatch(/^That's an older recovery key\. It was replaced on .*2026\. Enter the newest one\.$/);
  });
});
