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

vi.mock("@/lib/tauri.js", () => ({ openExternal: vi.fn(async () => {}) }));
vi.mock("@/lib/api/index.js", async (original) => ({
  ...(await original<typeof import("@/lib/api/index.js")>()),
  startReauth: vi.fn(),
  reauthenticate: vi.fn(),
  localReauthenticate: vi.fn(),
}));

setupRender();

const CODE = "c0dec0dec0dec0dec0dec0dec0dec0dec0dec0dec0dec0dec0dec0dec0dec0de";
const LOGIN_URL = `https://www.athion.me/auth/ide-login?code=${CODE}&app=flux`;
/** The id of the new key the account makes for the change. */
const NEW_KEY = "n".repeat(43);
const initial = useCryptoStore.getState();
const button = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === label);
const heading = () => document.querySelector('[role="dialog"] h2')?.textContent;
const text = () => document.querySelector('[role="dialog"]')?.textContent ?? "";
const shownKey = () => document.querySelector('[aria-label^="Recovery key"]');
const click = (label: string) => act(async () => button(label)!.click());
const wait = (ms: number) => act(async () => {
  await vi.advanceTimersByTimeAsync(ms);
});

function type(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

/** "I saved it", then the two groups asked for, then the dialog's last button. */
async function saveAndConfirm(done: string) {
  await click("I saved it");
  const groups = recoveryKeyGroups(useCryptoStore.getState().recovery!.digits);
  for (const input of document.querySelectorAll<HTMLInputElement>('input[aria-label^="Group"]')) {
    const n = Number(input.getAttribute("aria-label")!.slice("Group ".length));
    await act(async () => type(input, groups[n - 1]));
  }
  await click(done);
}

let removeDevice: MockInstance<DMKeyAccount["removeDevice"]>;
let startOver: MockInstance<DMKeyAccount["startOver"]>;

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(globalThis, { indexedDB: new IDBFactory() });
  useAuthStore.setState({ user: { id: "u-noah", email: "noah@example.com", username: "noah" } });
  useCryptoStore.setState(initial, true);
  vi.mocked(api.startReauth).mockResolvedValue({ code: CODE, expiresAt: "", loginUrl: "https://elsewhere.example/" });
  vi.mocked(api.reauthenticate).mockReset();
  vi.mocked(openExternal).mockClear();
  removeDevice = vi.spyOn(DMKeyAccount.prototype, "removeDevice").mockResolvedValue();
  startOver = vi.spyOn(DMKeyAccount.prototype, "startOver").mockResolvedValue();
  vi.spyOn(DMKeyAccount.prototype, "prepareKeyChange").mockResolvedValue(NEW_KEY);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("a fresh Athion approval before a key change", () => {
  it("removing a computer: approve in the browser first, then the new recovery key, then the removal with the approval", async () => {
    vi.mocked(api.reauthenticate)
      .mockResolvedValueOnce({ status: "pending" })
      .mockResolvedValueOnce({ status: "complete", grant: "grant-1" });
    act(() => useCryptoStore.getState().openRecovery({ kind: "remove", deviceId: "d-old", deviceName: "Old laptop" }));
    render(<RecoveryKeyDialog />);

    expect(heading()).toBe("Confirm it's you");
    expect(text()).toContain("Removing Old laptop gives your account a new encryption key");
    expect(shownKey()).toBeNull();

    await click("Continue in browser");
    expect(openExternal).toHaveBeenCalledWith(LOGIN_URL);
    expect(text()).toContain("Waiting for you to approve Flux in your browser.");
    await wait(2000);
    expect(heading()).toBe("Confirm it's you");
    await wait(2000);
    expect(api.reauthenticate).toHaveBeenCalledWith(CODE);
    // Asked for exactly this removal, to the new key made for it.
    expect(api.startReauth).toHaveBeenCalledWith({ action: "remove", deviceId: "d-old", keyId: NEW_KEY });

    expect(heading()).toBe("Your new recovery key");
    expect(shownKey()).not.toBeNull();
    await saveAndConfirm("Remove computer");
    expect(removeDevice).toHaveBeenCalledWith("d-old", expect.stringMatching(/^\d{40}$/), "grant-1");
    expect(useCryptoStore.getState().recovery).toBeNull();
  });

  it("setting up: approve first, then the recovery key, then the setup with the approval", async () => {
    const setUp = vi.spyOn(DMKeyAccount.prototype, "setUp").mockResolvedValue();
    vi.spyOn(DMKeyAccount.prototype, "prepareSetup").mockResolvedValue(NEW_KEY);
    vi.mocked(api.reauthenticate).mockResolvedValueOnce({ status: "complete", grant: "grant-setup" });
    act(() => useCryptoStore.getState().openRecovery({ kind: "setup" }));
    render(<RecoveryKeyDialog />);
    await click("Continue in browser");
    await wait(2000);
    expect(api.startReauth).toHaveBeenCalledWith({ action: "setup", keyId: NEW_KEY });
    expect(heading()).toBe("Save your recovery key");
    await saveAndConfirm("Done");
    expect(setUp).toHaveBeenCalledWith(expect.stringMatching(/^\d{40}$/), "grant-setup");
  });

  it("starting over and setting up ask too; replacing the recovery key doesn't", async () => {
    act(() => useCryptoStore.getState().openRecovery({ kind: "start-over" }));
    render(<RecoveryKeyDialog />);
    expect(heading()).toBe("Confirm it's you");
    expect(text()).toContain("Starting over gives your account a new encryption key");
    act(() => useCryptoStore.getState().openRecovery({ kind: "setup" }));
    expect(heading()).toBe("Confirm it's you");
    expect(text()).toContain("Setting up gives your account its encryption key");
    act(() => useCryptoStore.getState().openRecovery({ kind: "replace" }));
    expect(shownKey()).not.toBeNull();
  });

  it("another Athion account approving is refused with the server's reason, and can be tried again", async () => {
    vi.mocked(api.reauthenticate).mockRejectedValue(
      new ApiError(403, { error: "That Athion account isn't the one this Flux account signs in with" }),
    );
    act(() => useCryptoStore.getState().openRecovery({ kind: "start-over" }));
    render(<RecoveryKeyDialog />);
    await click("Continue in browser");
    await wait(2000);
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("That Athion account isn't the one this Flux account signs in with");
    expect(button("Continue in browser")).toBeTruthy();
    expect(shownKey()).toBeNull();
  });

  it("an approval that ran out is asked for again at the end, and the change then finishes by itself", async () => {
    vi.mocked(api.reauthenticate)
      .mockResolvedValueOnce({ status: "complete", grant: "grant-1" })
      .mockResolvedValueOnce({ status: "complete", grant: "grant-2" });
    startOver.mockRejectedValueOnce(new ApprovalNeeded());
    act(() => useCryptoStore.getState().openRecovery({ kind: "start-over" }));
    render(<RecoveryKeyDialog />);
    await click("Continue in browser");
    await wait(2000);
    await saveAndConfirm("Start over");

    expect(heading()).toBe("Confirm it's you");
    expect(text()).toContain("That approval ran out. Approve again to finish.");
    await click("Continue in browser");
    await wait(2000);
    expect(startOver.mock.calls.map((call) => call[1])).toEqual(["grant-1", "grant-2"]);
    expect(useCryptoStore.getState().recovery).toBeNull();
  });

  it("Cancel while waiting stops asking Athion", async () => {
    vi.mocked(api.reauthenticate).mockResolvedValue({ status: "pending" });
    act(() => useCryptoStore.getState().openRecovery({ kind: "start-over" }));
    render(<RecoveryKeyDialog />);
    await click("Continue in browser");
    await click("Cancel");
    await wait(10_000);
    expect(api.reauthenticate).not.toHaveBeenCalled();
    expect(heading()).toBe("Confirm it's you");
    expect(button("Continue in browser")).toBeTruthy();
  });
});
