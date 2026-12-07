import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { useAuthStore } from "@/stores/auth.js";
import { useCryptoStore } from "@/stores/crypto.js";
import { IDBFactory } from "fake-indexeddb";
import { DMKeyAccount } from "@/lib/dm-keys/account.js";
import { recoveryKeyGroups } from "@/lib/dm-keys/recovery-key.js";
import { render, setupRender } from "@/test/render.js";
import { RecoveryKeyDialog } from "../RecoveryKeyDialog.js";

setupRender();

const DIGITS = "4830917265503918824177012639485510297346";
const button = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === label)!;
const notes = () => [...document.querySelectorAll(".dm-keys-note")].map((n) => n.textContent);
const PATH = "/Users/noah/Documents/Flux recovery key.txt";

function type(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

/** "I saved it", the two groups asked for, then Done. */
async function confirm() {
  await act(async () => button("I saved it").click());
  const groups = recoveryKeyGroups(DIGITS);
  for (const input of document.querySelectorAll<HTMLInputElement>('input[aria-label^="Group"]')) {
    const n = Number(input.getAttribute("aria-label")!.slice("Group ".length));
    await act(async () => type(input, groups[n - 1]));
  }
  await act(async () => button("Done").click());
}

beforeEach(() => {
  vi.restoreAllMocks();
  Object.assign(globalThis, { indexedDB: new IDBFactory() });
  vi.mocked(invoke).mockReset();
  useAuthStore.setState({ user: { id: "u-noah", email: "noah@example.com", username: "noah" } });
  useCryptoStore.setState({ recovery: { purpose: { kind: "setup" }, digits: DIGITS, busy: false, error: null, approval: null } });
});

describe("saving the recovery key to a file", () => {
  it("asks where, and writes the file there only once the key change is done", async () => {
    const setUp = vi.spyOn(DMKeyAccount.prototype, "setUp").mockResolvedValue();
    vi.mocked(invoke).mockImplementation(async (command) => (command === "choose_recovery_key_file" ? { token: "t1", path: PATH } : PATH));
    render(<RecoveryKeyDialog />);
    await act(async () => button("Save to file").click());
    expect(notes()).toContain(`It will be saved as ${PATH} when you finish.`);
    // Nothing written yet: the key isn't valid, and the place may hold the old key's file.
    expect(vi.mocked(invoke).mock.calls.map(([command]) => command)).toEqual(["choose_recovery_key_file"]);
    await confirm();
    expect(setUp).toHaveBeenCalled();
    const write = vi.mocked(invoke).mock.calls.find(([command]) => command === "write_recovery_key_file")!;
    const args = write[1] as { token: string; contents: string };
    expect(args.token).toBe("t1");
    expect(args.contents).toContain("48309 17265 50391 88241 77012 63948 55102 97346");
    expect(args.contents).toContain("Account: noah");
    expect(useCryptoStore.getState().recovery).toBeNull();
  });

  it("writes nothing when the change doesn't go through", async () => {
    vi.spyOn(DMKeyAccount.prototype, "setUp").mockRejectedValue(new Error("The server said no"));
    vi.mocked(invoke).mockResolvedValueOnce({ token: "t1", path: PATH });
    render(<RecoveryKeyDialog />);
    await act(async () => button("Save to file").click());
    await confirm();
    expect(vi.mocked(invoke).mock.calls.map(([command]) => command)).toEqual(["choose_recovery_key_file"]);
  });

  it("keeps the key on screen when its file can't be written after the change", async () => {
    vi.spyOn(DMKeyAccount.prototype, "setUp").mockResolvedValue();
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === "choose_recovery_key_file") return { token: "t1", path: PATH };
      throw new Error("Permission denied");
    });
    render(<RecoveryKeyDialog />);
    await act(async () => button("Save to file").click());
    await confirm();
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Your new recovery key is in place, but its file couldn't be saved. Copy the key now.");
    expect(document.querySelector('[aria-label^="Recovery key"]')).not.toBeNull();
    expect(button("Close")).toBeTruthy();
  });

  it("says nothing when the save dialog was cancelled", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(null);
    render(<RecoveryKeyDialog />);
    await act(async () => button("Save to file").click());
    expect(notes().some((n) => n?.includes("saved as"))).toBe(false);
    expect(document.querySelector('[role="alert"]')).toBeNull();
  });

  it("says so when the save dialog couldn't open", async () => {
    vi.mocked(invoke).mockRejectedValueOnce("No dialog");
    render(<RecoveryKeyDialog />);
    await act(async () => button("Save to file").click());
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("The file couldn't be saved. Copy the key instead.");
  });
});
