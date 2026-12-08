import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import * as api from "@/lib/api/index.js";
import { ApiError } from "@/lib/api/base.js";
import { ApprovalNeeded, DMKeyAccount } from "@/lib/dm-keys/account.js";
import { recoveryKeyGroups } from "@/lib/dm-keys/recovery-key.js";
import { openExternal } from "@/lib/tauri.js";
import { useAuthStore } from "@/stores/auth.js";
import { useCryptoStore } from "@/stores/crypto.js";
import { render, setupRender } from "@/test/render.js";
import { RecoveryKeyDialog } from "../RecoveryKeyDialog.js";

// Someone who joined with a setup code (src/lib/setup-code.ts): the code approves setting up, so
// they never see "Confirm it's you" for it; the rest goes through Athion, where they choose a
// password.

vi.mock("@/lib/tauri.js", () => ({ openExternal: vi.fn(async () => {}) }));
vi.mock("@/lib/api/index.js", async (original) => ({
  ...(await original<typeof import("@/lib/api/index.js")>()),
  startReauth: vi.fn(),
  reauthenticate: vi.fn(),
  approveWithSetupCode: vi.fn(),
}));

setupRender();

const CODE = "c0dec0dec0dec0dec0dec0dec0dec0dec0dec0dec0dec0dec0dec0dec0dec0de";
const LOGIN_URL = `https://www.athion.me/auth/ide-login?code=${CODE}&app=flux`;
const NEW_KEY = "n".repeat(43);
const PASS = "a".repeat(64);
const TOKEN = "b".repeat(64);
const initial = useCryptoStore.getState();
const button = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === label);
const heading = () => document.querySelector('[role="dialog"] h2')?.textContent;
const text = () => document.querySelector('[role="dialog"]')?.textContent ?? "";
const click = (label: string) => act(async () => button(label)!.click());
const settle = () => act(async () => {
  await vi.advanceTimersByTimeAsync(0);
});
const keep = (userId: string) =>
  localStorage.setItem("flux-setup-code", JSON.stringify({ userId, pass: PASS, passwordToken: TOKEN }));

function type(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function saveAndConfirm(done: string) {
  await click("I saved it");
  const groups = recoveryKeyGroups(useCryptoStore.getState().recovery!.digits);
  for (const input of document.querySelectorAll<HTMLInputElement>('input[aria-label^="Group"]')) {
    const n = Number(input.getAttribute("aria-label")!.slice("Group ".length));
    await act(async () => type(input, groups[n - 1]));
  }
  await click(done);
}

let setUp: MockInstance<DMKeyAccount["setUp"]>;

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  Object.assign(globalThis, { indexedDB: new IDBFactory() });
  useAuthStore.setState({ user: { id: "u-riley", email: "riley@example.com", username: "RayRayD" } });
  useCryptoStore.setState(initial, true);
  vi.mocked(api.startReauth).mockResolvedValue({ code: CODE, expiresAt: "", loginUrl: "https://elsewhere.example/" });
  vi.mocked(api.reauthenticate).mockReset();
  vi.mocked(api.approveWithSetupCode).mockReset();
  vi.mocked(openExternal).mockClear();
  setUp = vi.spyOn(DMKeyAccount.prototype, "setUp").mockResolvedValue();
  vi.spyOn(DMKeyAccount.prototype, "prepareSetup").mockResolvedValue(NEW_KEY);
  vi.spyOn(DMKeyAccount.prototype, "prepareKeyChange").mockResolvedValue(NEW_KEY);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("setting up after joining with a code", () => {
  it("goes straight to the recovery key, approved by the code: no browser, and no flash of Confirm it's you", async () => {
    keep("u-riley");
    vi.mocked(api.approveWithSetupCode).mockResolvedValue({ status: "complete", grant: "grant-code" });
    // Every heading the dialog ever puts on the page, however briefly.
    const headings: string[] = [];
    const watcher = new MutationObserver((records) => {
      for (const node of records.flatMap((r) => [...r.addedNodes])) {
        if (node instanceof Element) headings.push(...[...node.querySelectorAll("h2")].map((h) => h.textContent ?? ""));
      }
    });
    watcher.observe(document.body, { childList: true, subtree: true, characterData: true });
    act(() => useCryptoStore.getState().openRecovery({ kind: "setup" }));
    render(<RecoveryKeyDialog />);
    await settle();
    watcher.disconnect();

    expect(headings).not.toContain("Confirm it's you");
    expect(heading()).toBe("Save your recovery key");
    expect(api.approveWithSetupCode).toHaveBeenCalledWith({ action: "setup", keyId: NEW_KEY, pass: PASS });
    expect(api.startReauth).not.toHaveBeenCalled();
    expect(openExternal).not.toHaveBeenCalled();
    await saveAndConfirm("Done");
    expect(setUp).toHaveBeenCalledWith(expect.stringMatching(/^\d{40}$/), "grant-code");
  });

  it("an approval that ran out while the key was saved is given again by the code, and setting up finishes", async () => {
    keep("u-riley");
    vi.mocked(api.approveWithSetupCode)
      .mockResolvedValueOnce({ status: "complete", grant: "grant-1" })
      .mockResolvedValueOnce({ status: "complete", grant: "grant-2" });
    setUp.mockRejectedValueOnce(new ApprovalNeeded());
    act(() => useCryptoStore.getState().openRecovery({ kind: "setup" }));
    render(<RecoveryKeyDialog />);
    await settle();
    await saveAndConfirm("Done");
    await settle();

    expect(setUp.mock.calls.map((call) => call[1])).toEqual(["grant-1", "grant-2"]);
    expect(useCryptoStore.getState().recovery).toBeNull();
    expect(openExternal).not.toHaveBeenCalled();
  });

  it("a code the server no longer takes: the usual approval asks, saying why, and Athion's page asks for a new password", async () => {
    keep("u-riley");
    vi.mocked(api.approveWithSetupCode).mockRejectedValue(new ApiError(403, { error: "That code's approval isn't for this sign-in" }));
    vi.mocked(api.reauthenticate).mockResolvedValue({ status: "complete", grant: "grant-athion" });
    act(() => useCryptoStore.getState().openRecovery({ kind: "setup" }));
    render(<RecoveryKeyDialog />);
    await settle();

    expect(heading()).toBe("Confirm it's you");
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Your code couldn't approve this");
    expect(text()).toContain("Athion asks you to choose a password to confirm it's you");
    expect(openExternal).not.toHaveBeenCalled();

    await click("Continue in browser");
    expect(openExternal).toHaveBeenCalledWith(`${LOGIN_URL}#first=${TOKEN}`);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(heading()).toBe("Save your recovery key");
    expect(api.approveWithSetupCode).toHaveBeenCalledTimes(1);
  });

  it("removing a computer never uses the code: Athion asks, and the member chooses a password there", async () => {
    keep("u-riley");
    act(() => useCryptoStore.getState().openRecovery({ kind: "remove", deviceId: "d-old", deviceName: "Old laptop" }));
    render(<RecoveryKeyDialog />);
    await settle();
    expect(heading()).toBe("Confirm it's you");
    expect(text()).toContain("Athion asks you to choose a password");
    vi.mocked(api.reauthenticate).mockResolvedValue({ status: "pending" });
    await click("Continue in browser");
    expect(api.approveWithSetupCode).not.toHaveBeenCalled();
    expect(api.startReauth).toHaveBeenCalledWith({ action: "remove", deviceId: "d-old", keyId: NEW_KEY });
    expect(openExternal).toHaveBeenCalledWith(`${LOGIN_URL}#first=${TOKEN}`);
  });

  it("another account's code on this computer is never used or sent", async () => {
    keep("u-someone-else");
    act(() => useCryptoStore.getState().openRecovery({ kind: "setup" }));
    render(<RecoveryKeyDialog />);
    await settle();
    expect(heading()).toBe("Confirm it's you");
    expect(text()).toContain("Athion asks for your password");
    vi.mocked(api.reauthenticate).mockResolvedValue({ status: "pending" });
    await click("Continue in browser");
    expect(api.approveWithSetupCode).not.toHaveBeenCalled();
    expect(openExternal).toHaveBeenCalledWith(LOGIN_URL);
  });
});
