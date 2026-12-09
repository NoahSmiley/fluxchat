import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DMChannel } from "@/types/shared.js";
import { useCryptoStore } from "@/stores/crypto.js";
import { render, setupRender } from "@/test/render.js";
import { DMKeysGate, STUCK_TEXT } from "../DMKeysGate.js";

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

  it("puts the password in the composer's place while locked, with a clear message for a wrong one", async () => {
    const enterPassword = vi.fn(async () => "That password isn't right.");
    useCryptoStore.setState({ mode: "locked", notices: {}, enterPassword });
    render(<DMKeysGate dm={dm}><div className="composer-stand-in" /></DMKeysGate>);
    expect(document.querySelector(".composer-stand-in")).toBeNull();
    expect(document.querySelector(".dm-keys-unlock")?.textContent).toContain("Enter your password to unlock your messages");

    const input = document.querySelector<HTMLInputElement>('input[aria-label="Password"]')!;
    expect(input.type).toBe("password");
    act(() => type(input, "not it at all"));
    await act(async () => button("Unlock")!.click());
    expect(enterPassword).toHaveBeenCalledWith("not it at all");
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("That password isn't right.");
    // No start over before the password was tried and didn't open the keys.
    expect(button("Start over")).toBeUndefined();

    // Unlocked: the composer is back.
    act(() => useCryptoStore.setState({ mode: "ready" }));
    expect(document.querySelector(".composer-stand-in")).not.toBeNull();
  });

  it("when the password didn't open the keys here: says a computer that has them can, or start over", async () => {
    const openChange = vi.fn();
    useCryptoStore.setState({ mode: "locked", notices: {}, stuck: true, openChange });
    render(<DMKeysGate dm={dm}><div className="composer-stand-in" /></DMKeysGate>);
    expect(document.querySelector(".dm-keys-unlock")!.textContent).toContain(STUCK_TEXT);
    expect(STUCK_TEXT).toContain("open Flux there and enter your password when it asks (or in Settings, Privacy)");
    expect(STUCK_TEXT).toContain("messages none of your computers has are lost");
    // Still there, to try again once a computer that has the keys moved them.
    expect(document.querySelector('input[aria-label="Password"]')).not.toBeNull();
    await act(async () => button("Start over")!.click());
    expect(openChange).toHaveBeenCalledWith({ kind: "start-over" });
  });

  it("right after signing in, says it's opening the messages instead of asking for the password again", () => {
    useCryptoStore.setState({ mode: "locked", notices: {}, finishing: true });
    render(<DMKeysGate dm={dm}><div className="composer-stand-in" /></DMKeysGate>);
    expect(document.querySelector(".dm-keys-unlock")?.textContent).toContain("Opening your messages");
    expect(document.querySelector('input[aria-label="Password"]')).toBeNull();
  });

  it("someone who joined with a code and has no password yet is asked to choose one first", async () => {
    const openChoosePassword = vi.fn();
    useCryptoStore.setState({ mode: "locked", notices: {}, needsPassword: true, openChoosePassword });
    render(<DMKeysGate dm={dm}><div className="composer-stand-in" /></DMKeysGate>);
    expect(document.querySelector('input[aria-label="Password"]')).toBeNull();
    await act(async () => button("Choose a password")!.click());
    expect(openChoosePassword).toHaveBeenCalled();
  });

  it("no password and no token here (joined in 0.7): asks for the setup code they were sent, says what's wrong with one, and goes on to choose the password", async () => {
    const enterCode = vi.fn(async (code: string) => {
      if (code !== "482913057612") return "That code isn't right. Check it and try again.";
      useCryptoStore.setState({ needsCode: false, needsPassword: true, choosing: true });
      return null;
    });
    const enterPassword = vi.fn(async () => null);
    useCryptoStore.setState({ mode: "locked", notices: {}, needsCode: true, enterCode, enterPassword });
    render(<DMKeysGate dm={dm}><div className="composer-stand-in" /></DMKeysGate>);
    const panel = document.querySelector(".dm-keys-unlock")!;
    expect(document.querySelector(".composer-stand-in")).toBeNull();
    expect(panel.querySelector(".dm-keys-unlock-title")?.textContent).toBe("Choose a password to read your messages");
    expect(panel.querySelector(".dm-keys-unlock-text")?.textContent).toBe("Enter the setup code you were sent to choose one.");
    // Not the password they don't have.
    expect(panel.textContent).not.toContain("Enter your password");
    expect(document.querySelector('input[aria-label="Password"]')).toBeNull();

    const code = document.querySelector<HTMLInputElement>('input[aria-label="Your code"]')!;
    expect(code.placeholder).toBe("Enter your code");
    expect(button("Continue")!.disabled).toBe(true);
    // The twelfth digit sends it, grouped as it is read.
    act(() => type(code, "5555 6666 7777"));
    await flush();
    expect(enterCode).toHaveBeenLastCalledWith("555566667777");
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("That code isn't right. Check it and try again.");
    // Corrected in place (still twelve digits), it goes with Continue.
    act(() => type(code, "4829-1305-7612"));
    expect(code.value).toBe("4829 1305 7612");
    expect(document.querySelector('[role="alert"]')).toBeNull();
    await act(async () => button("Continue")!.click());
    expect(enterCode).toHaveBeenLastCalledWith("482913057612");
    // Then choosing the password, and nothing typed went anywhere as a password.
    expect(document.querySelector(".dm-keys-unlock")?.textContent).toContain("Choose a password to read your messages on this computer");
    expect(useCryptoStore.getState().choosing).toBe(true);
    expect(enterPassword).not.toHaveBeenCalled();
  });

  it("no password and no token here, on a computer not set up: the notice offers to choose one, not to enter it", async () => {
    const openChoosePassword = vi.fn();
    useCryptoStore.setState({ mode: "unset", notices: {}, needsCode: true, openChoosePassword });
    render(<DMKeysGate dm={dm}><div className="composer-stand-in" /></DMKeysGate>);
    expect(document.querySelector(".composer-stand-in")).not.toBeNull();
    expect(document.querySelector(".dm-keys-notice")?.textContent).toContain("Your messages are only on this computer. Choose a password");
    expect(button("Enter password")).toBeUndefined();
    await act(async () => button("Choose a password")!.click());
    expect(openChoosePassword).toHaveBeenCalled();
  });

  it("a computer signed in before passwords asks for it once to set up, and Later puts that off", async () => {
    const enterPassword = vi.fn(async () => null);
    useCryptoStore.setState({ mode: "unset", notices: {}, enterPassword });
    render(<DMKeysGate dm={dm}><div className="composer-stand-in" /></DMKeysGate>);
    // Sending goes on meanwhile.
    expect(document.querySelector(".composer-stand-in")).not.toBeNull();
    expect(document.querySelector(".dm-keys-notice")?.textContent).toContain("Your messages are only on this computer. Enter your password once");
    await act(async () => button("Enter password")!.click());
    expect(heading()).toBe("Enter your password");
    const input = document.querySelector<HTMLInputElement>('[role="dialog"] input[aria-label="Password"]')!;
    act(() => type(input, "correct horse battery staple"));
    await act(async () => button("Continue")!.click());
    expect(enterPassword).toHaveBeenCalledWith("correct horse battery staple");
    await act(async () => button("Later")!.click());
    expect(document.querySelector(".dm-keys-notice")).toBeNull();
  });

  it("a computer still on a recovery key asks for the password once to finish moving", () => {
    useCryptoStore.setState({ mode: "ready", notices: {}, onRecoveryKey: true });
    render(<DMKeysGate dm={dm}><div className="composer-stand-in" /></DMKeysGate>);
    expect(document.querySelector(".dm-keys-notice")?.textContent).toContain("Flux now opens your messages with your Athion password. Enter it once on this computer to finish moving.");
    expect(button("Enter password")).toBeTruthy();
    act(() => useCryptoStore.setState({ onRecoveryKey: false }));
    expect(document.querySelector(".dm-keys-notice")).toBeNull();
  });

  it("after a reset by email, a computer that has the messages asks for the new password, and says why", async () => {
    const enterPassword = vi.fn(async () => null);
    useCryptoStore.setState({ mode: "ready", notices: {}, resetByEmail: true, enterPassword });
    render(<DMKeysGate dm={dm}><div className="composer-stand-in" /></DMKeysGate>);
    // Sending goes on meanwhile: the keys are here.
    expect(document.querySelector(".composer-stand-in")).not.toBeNull();
    expect(document.querySelector(".dm-keys-notice")?.textContent).toContain("Your password changed. Enter the new one on this computer so your other computers can open your messages.");
    await act(async () => button("Enter password")!.click());
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Until then, don't reinstall Flux or clear its data on this computer.");
    act(() => type(document.querySelector<HTMLInputElement>('[role="dialog"] input[aria-label="Password"]')!, "correct horse battery staple"));
    await act(async () => button("Continue")!.click());
    expect(enterPassword).toHaveBeenCalledWith("correct horse battery staple");
    act(() => useCryptoStore.setState({ resetByEmail: false }));
    expect(document.querySelector(".dm-keys-notice")).toBeNull();
  });

  it("says which computers joined the account, and that a version tried to change a computer's keys", async () => {
    const dismissJoined = vi.fn(() => useCryptoStore.setState({ joined: [] }));
    useCryptoStore.setState({ mode: "ready", notices: {}, alert: "tampered", joined: [{ id: "d2", name: "Laptop", platform: "macOS" }], dismissJoined });
    render(<DMKeysGate dm={dm}><div className="composer-stand-in" /></DMKeysGate>);
    const text = [...document.querySelectorAll(".dm-keys-notice")].map((n) => n.textContent).join(" ");
    expect(text).toContain("A computer was added to your account: Laptop.");
    expect(text).toContain("it tried to add a computer, change one's keys, or leave this one out");
    // The password can't fix what the alert is about: it isn't offered here.
    const tamperedAlert = [...document.querySelectorAll(".dm-keys-notice")].find((n) => n.textContent?.includes("tried to add a computer"))!;
    expect(tamperedAlert.textContent).not.toContain("Enter password");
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
    const openChange = vi.fn();
    useCryptoStore.setState({ mode: "ready", notices: {}, alert: "removal-lost", joined: [], lostRemoval: { id: "d-old", name: "Old laptop" }, openChange });
    render(<DMKeysGate dm={dm}><div className="composer-stand-in" /></DMKeysGate>);
    expect(document.querySelector(".dm-keys-notice")!.textContent).toContain("A computer you removed is back in your key backup");
    await act(async () => button("Remove Old laptop again")!.click());
    expect(openChange).toHaveBeenCalledWith({ kind: "remove", deviceId: "d-old", deviceName: "Old laptop" });
  });

  it("says when the server has gone behind this computer, and offers to put its keys back", async () => {
    const openRestore = vi.fn();
    useCryptoStore.setState({ mode: "ready", notices: {}, alert: "server-behind", joined: [], openRestore });
    render(<DMKeysGate dm={dm}><div className="composer-stand-in" /></DMKeysGate>);
    const alert = document.querySelector(".dm-keys-notice")!;
    expect(alert.textContent).toContain("Your Flux server has an older copy of your keys than this computer");
    expect(alert.textContent).not.toContain("Enter password");
    await act(async () => button("Put mine back")!.click());
    expect(openRestore).toHaveBeenCalled();
  });

  it("says, when the backup changed in a way it couldn't check, to enter the password before reinstalling, and takes it", async () => {
    const enterPassword = vi.fn(async () => null);
    useCryptoStore.setState({ mode: "ready", notices: {}, alert: "untrusted-backup", joined: [], enterPassword });
    render(<DMKeysGate dm={dm}><div className="composer-stand-in" /></DMKeysGate>);
    const alert = document.querySelector(".dm-keys-notice")!.textContent!;
    expect(alert).toContain("enter your password here before you reinstall Flux or clear its data");
    await act(async () => button("Enter password")!.click());
    const input = document.querySelector<HTMLInputElement>('[role="dialog"] input[aria-label="Password"]')!;
    act(() => type(input, "correct horse battery staple"));
    await act(async () => button("Continue")!.click());
    expect(enterPassword).toHaveBeenCalledWith("correct horse battery staple");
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

});
