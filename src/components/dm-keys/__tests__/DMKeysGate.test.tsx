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
  it("after the other person's key changed: sending waits; compare codes, accept that key, then share the earlier messages", async () => {
    const reshare = vi.fn(async () => {});
    const acknowledge = vi.fn(async () => {
      useCryptoStore.setState({ notices: {} });
      return true;
    });
    useCryptoStore.setState({
      mode: "ready",
      notices: { "u-maya": { userId: "u-maya", kind: "changed", contact: { keyId: "k2", publicKey: "", setUp: true, seenAt: "" } } },
      safetyCodeFor: async () => ({ code: "11111 22222 33333 44444 55555 66666", keyId: "k2", verified: false }),
      acknowledge,
      reshare,
    });
    render(<DMKeysGate dm={dm}><div className="composer-stand-in" /></DMKeysGate>);
    expect(document.querySelector(".dm-keys-notice")?.textContent).toContain("maya's encryption key changed");
    // Nothing goes to the new key until it is accepted here.
    expect(document.querySelector(".composer-stand-in")).toBeNull();

    act(() => button("Compare codes")!.click());
    await flush();
    expect(heading()).toBe("Compare codes with maya");
    expect(document.querySelector('[aria-label^="Safety code"]')?.textContent).toBe("11111 22222 3333344444 55555 66666");

    // Accepting the key the code was for ends the notice and brings the composer back; the dialog
    // goes on to the re-share, which waits for a yes, sealed to that same key.
    await act(async () => button("The codes match")!.click());
    expect(acknowledge).toHaveBeenCalledWith("u-maya", "k2", true);
    expect(document.querySelector(".dm-keys-notice")).toBeNull();
    expect(document.querySelector(".composer-stand-in")).not.toBeNull();
    expect(heading()).toBe("Share earlier messages?");
    expect(reshare).not.toHaveBeenCalled();
    await act(async () => button("Share")!.click());
    expect(reshare).toHaveBeenCalledWith("dm-1", "u-maya", "k2");
    expect(heading()).toBe("Messages shared");
  });

  it("accepts only the key it showed: Accept new key takes the notice's, and a key that changed meanwhile isn't taken", async () => {
    const acknowledge = vi.fn(async () => false);
    useCryptoStore.setState({
      mode: "ready",
      notices: { "u-maya": { userId: "u-maya", kind: "changed", contact: { keyId: "k2", publicKey: "", setUp: true, seenAt: "" } } },
      safetyCodeFor: async () => ({ code: "11111 22222 33333 44444 55555 66666", keyId: "k3", verified: false }),
      acknowledge,
    });
    render(<DMKeysGate dm={dm}><div className="composer-stand-in" /></DMKeysGate>);
    await act(async () => button("Accept new key")!.click());
    expect(acknowledge).toHaveBeenLastCalledWith("u-maya", "k2");
    act(() => button("Compare codes")!.click());
    await flush();
    await act(async () => button("The codes match")!.click());
    expect(acknowledge).toHaveBeenLastCalledWith("u-maya", "k3", true);
    expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toContain("maya's key changed again");
    expect(heading()).toBe("Compare codes with maya");
  });

  it("says a message sealed with a key they never used wasn't shown, and that a backup change couldn't be checked", async () => {
    const acknowledge = vi.fn(async () => true);
    useCryptoStore.setState({
      mode: "ready",
      alert: "untrusted-backup",
      notices: { "u-maya": { userId: "u-maya", kind: "unknown-key", contact: { keyId: "kx", publicKey: "", setUp: true, seenAt: "" } } },
      acknowledge,
    });
    render(<DMKeysGate dm={dm}><div className="composer-stand-in" /></DMKeysGate>);
    const notices = [...document.querySelectorAll(".dm-keys-notice")].map((n) => n.textContent ?? "");
    expect(notices.some((n) => n.includes("sealed with a key maya hasn't used"))).toBe(true);
    expect(notices.some((n) => n.includes("couldn't check, so it kept its keys"))).toBe(true);
    // Sending to maya's own key is fine meanwhile.
    expect(document.querySelector(".composer-stand-in")).not.toBeNull();
    const unknown = [...document.querySelectorAll(".dm-keys-notice")].find((n) => n.textContent?.includes("hasn't used"))!;
    await act(async () => [...unknown.querySelectorAll("button")].find((b) => b.textContent === "Got it")!.click());
    expect(acknowledge).toHaveBeenCalledWith("u-maya", "kx");
    // The alert stays until it is dismissed.
    const dismissAlert = vi.fn(() => useCryptoStore.setState({ alert: null }));
    useCryptoStore.setState({ dismissAlert });
    const alertBar = [...document.querySelectorAll(".dm-keys-notice")].find((n) => n.textContent?.includes("couldn't check"))!;
    await act(async () => [...alertBar.querySelectorAll("button")].find((b) => b.textContent === "Got it")!.click());
    expect(dismissAlert).toHaveBeenCalled();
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

  it("says which computers joined the account, and that a version tried to change a computer's keys", async () => {
    const dismissJoined = vi.fn(() => useCryptoStore.setState({ joined: [] }));
    useCryptoStore.setState({ mode: "ready", notices: {}, alert: "tampered", joined: [{ id: "d2", name: "Laptop", platform: "macOS" }], dismissJoined });
    render(<DMKeysGate dm={dm}><div className="composer-stand-in" /></DMKeysGate>);
    const text = [...document.querySelectorAll(".dm-keys-notice")].map((n) => n.textContent).join(" ");
    expect(text).toContain("A computer was added to your account: Laptop.");
    expect(text).toContain("it tried to add a computer, change one's keys, or leave this one out");
    // The recovery key can't fix what the alert is about: it isn't offered here.
    const tamperedAlert = [...document.querySelectorAll(".dm-keys-notice")].find((n) => n.textContent?.includes("tried to add a computer"))!;
    expect(tamperedAlert.textContent).not.toContain("Enter recovery key");
    await act(async () => [...document.querySelectorAll(".dm-keys-notice")].find((n) => n.textContent?.includes("Laptop"))!.querySelector("button")!.click());
    expect(dismissJoined).toHaveBeenCalled();
  });

  it("names the computers that joined while a removed one was in, until the person has seen them", async () => {
    const dismissJoinedWhile = vi.fn(() => useCryptoStore.setState({ joinedWhile: null }));
    useCryptoStore.setState({
      mode: "ready", notices: {}, alert: null, joined: [], dismissJoinedWhile,
      joinedWhile: { removed: "Stolen laptop", devices: [{ id: "d9", name: "Mac", platform: "macOS" }] },
    });
    render(<DMKeysGate dm={dm}><div className="composer-stand-in" /></DMKeysGate>);
    const notice = document.querySelector(".dm-keys-notice")!;
    expect(notice.textContent).toContain("While Stolen laptop was in your account, this computer joined: Mac.");
    await act(async () => notice.querySelector("button")!.click());
    expect(dismissJoinedWhile).toHaveBeenCalled();
    expect(document.querySelector(".dm-keys-notice")).toBeNull();
  });

  it("says when a computer this one removed is back in the backup, and offers to remove it again", async () => {
    const openRecovery = vi.fn();
    useCryptoStore.setState({ mode: "ready", notices: {}, alert: "removal-lost", joined: [], lostRemoval: { id: "d-old", name: "Old laptop" }, openRecovery });
    render(<DMKeysGate dm={dm}><div className="composer-stand-in" /></DMKeysGate>);
    expect(document.querySelector(".dm-keys-notice")!.textContent).toContain("A computer you removed is back in your key backup");
    await act(async () => button("Remove Old laptop again")!.click());
    expect(openRecovery).toHaveBeenCalledWith({ kind: "remove", deviceId: "d-old", deviceName: "Old laptop" });
  });

  it("says when the server has gone behind this computer, and offers to put its keys back", async () => {
    const openRestore = vi.fn();
    useCryptoStore.setState({ mode: "ready", notices: {}, alert: "server-behind", joined: [], openRestore });
    render(<DMKeysGate dm={dm}><div className="composer-stand-in" /></DMKeysGate>);
    const alert = document.querySelector(".dm-keys-notice")!;
    expect(alert.textContent).toContain("Your Flux server has an older copy of your keys than this computer");
    expect(alert.textContent).not.toContain("Enter recovery key");
    await act(async () => button("Put mine back")!.click());
    expect(openRestore).toHaveBeenCalled();
  });

  it("says, when the backup changed in a way it couldn't check, to enter the new recovery key before reinstalling", () => {
    useCryptoStore.setState({ mode: "ready", notices: {}, alert: "untrusted-backup", joined: [] });
    render(<DMKeysGate dm={dm}><div className="composer-stand-in" /></DMKeysGate>);
    const alert = document.querySelector(".dm-keys-notice")!.textContent!;
    expect(alert).toContain("enter your new recovery key here before you reinstall Flux or clear its data");
    expect(button("Enter recovery key")).toBeDefined();
  });

  it("keeps Put mine back offered after Got it while the server is still behind, and says not to reinstall first", async () => {
    const openRestore = vi.fn();
    useCryptoStore.setState({ mode: "ready", notices: {}, alert: "server-behind", serverBehind: true, joined: [], openRestore });
    render(<DMKeysGate dm={dm}><div className="composer-stand-in" /></DMKeysGate>);
    expect(document.querySelector(".dm-keys-notice")!.textContent).toContain("before you reinstall Flux");
    await act(async () => button("Got it")!.click());
    expect(useCryptoStore.getState().alert).toBeNull();
    await act(async () => button("Put mine back")!.click());
    expect(openRestore).toHaveBeenCalled();
  });

  it("says when a key changed and changed back, and keeping it accepts the key they had", async () => {
    const acknowledge = vi.fn(async () => true);
    useCryptoStore.setState({
      mode: "ready",
      notices: { "u-maya": { userId: "u-maya", kind: "changed", back: true, contact: { keyId: "k1", publicKey: "", setUp: true, seenAt: "" } } },
      acknowledge,
    });
    render(<DMKeysGate dm={dm}><div className="composer-stand-in" /></DMKeysGate>);
    expect(document.querySelector(".composer-stand-in")).toBeNull();
    expect(document.querySelector(".dm-keys-notice")?.textContent).toContain("maya's encryption key changed, then changed back.");
    await act(async () => button("Keep this key")!.click());
    expect(acknowledge).toHaveBeenCalledWith("u-maya", "k1");
  });

  it("says, where the person chooses to start over, that it signs them out everywhere else", async () => {
    useCryptoStore.setState({ mode: "locked", notices: {} });
    render(<DMKeysGate dm={dm}><div className="composer-stand-in" /></DMKeysGate>);
    await act(async () => button("I don't have my recovery key")!.click());
    expect(heading()).toBe("No recovery key?");
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Flux signs you out everywhere else.");
    expect(button("Start over")).toBeTruthy();
  });

  it("says what was wrong with a recovery key", () => {
    expect(unlockError({ ok: true })).toBeNull();
    expect(unlockError({ ok: false, reason: "format" })).toBe("A recovery key is 40 digits.");
    expect(unlockError({ ok: false, reason: "older", replacedAt: "2026-02-11T09:30:00Z" })).toMatch(/^That's an older recovery key\. It was replaced on .*2026\. Enter the newest one\.$/);
  });
});
