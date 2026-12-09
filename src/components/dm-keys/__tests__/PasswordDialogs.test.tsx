// The dialogs that take the Athion password (docs/E2EE.md, "The password"): removing a computer
// and starting over, confirmed with it; a first password for someone who joined with a code; a
// new password; putting the keys back when that changes the account's key; and the new password
// after a reset by email. The store is the
// real one; the account and the server are stand-ins, and the derivation a fast fake.
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import * as api from "@/lib/api/index.js";
import { ApiError } from "@/lib/api/base.js";
import { DMKeyAccount, type DMKeyMode } from "@/lib/dm-keys/account.js";
import { PASSWORD_RISKS } from "@/lib/password/rules.js";
import { useAuthStore } from "@/stores/auth.js";
import { useCryptoStore } from "@/stores/crypto.js";
import { fakeKeys, KDF, openFor, SALT, vaultFor } from "@/stores/__tests__/password-fakes.js";
import { render, setupRender } from "@/test/render.js";
import { KeyChangeDialog } from "../KeyChangeDialog.js";
import { ChangePasswordDialog, ChoosePasswordDialog, ResetPasswordDialog } from "../PasswordDialogs.js";
import { RestoreDialog } from "../RestoreDialog.js";
import { DMKeysGate } from "../DMKeysGate.js";
import { sha256Hex } from "@/lib/setup-code.js";
import type { DMChannel } from "@/types/shared.js";

vi.mock("@/lib/password/derive.js", async (original) => {
  const { fakeKeys: fake } = await import("@/stores/__tests__/password-fakes.js");
  return { ...(await original<typeof import("@/lib/password/derive.js")>()), derivePasswordKeys: vi.fn(fake) };
});
vi.mock("@/lib/api/index.js", async (original) => ({
  ...(await original<typeof import("@/lib/api/index.js")>()),
  getSession: vi.fn(async () => null),
  passwordPrelogin: vi.fn(),
  passwordConfirm: vi.fn(),
  passwordVault: vi.fn(),
  passwordVaultReplace: vi.fn(),
  passwordChange: vi.fn(),
  passwordFirst: vi.fn(),
  passwordVaultStatus: vi.fn(),
  setupCodePasswordUsable: vi.fn(),
  claimSetupCode: vi.fn(),
}));

setupRender();

const PASSWORD = "correct horse battery staple";
const NEXT = "a new and longer pass phrase";
const V = `${"v".repeat(42)}s`;
const NEW_KEY = "n".repeat(43);
const NEXT_V = `${"x".repeat(42)}w`;
const riley = { id: "u-riley", email: "riley@example.com", username: "RayRayD" };
const initial = useCryptoStore.getState();
const button = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === label);
const heading = () => document.querySelector('[role="dialog"] h2')?.textContent;
const dialogText = () => document.querySelector('[role="dialog"]')?.textContent ?? "";
const input = (label: string) => document.querySelector<HTMLInputElement>(`[role="dialog"] input[aria-label="${label}"]`)!;
const alertText = () => document.querySelector('[role="dialog"] [role="alert"]')?.textContent ?? "";
/**
 * Waits until `check` passes: the password's keys and the vault take a few turns of WebCrypto.
 * Each turn is its own act, so what it rendered is on the page before `check` looks.
 */
async function until(check: () => void) {
  for (let turn = 0; turn < 100; turn++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    try {
      check();
      return;
    } catch {
      // Not yet.
    }
  }
  check();
}

async function type(label: string, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(label), value);
    input(label).dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const click = (label: string) => act(async () => button(label)!.click());

let mode: DMKeyMode = "ready";

beforeEach(async () => {
  Object.assign(globalThis, { indexedDB: new IDBFactory() });
  localStorage.clear();
  useCryptoStore.setState(initial, true);
  for (const fn of [
    api.passwordPrelogin, api.passwordConfirm, api.passwordVault, api.passwordVaultReplace, api.passwordChange, api.passwordFirst, api.passwordVaultStatus,
    api.setupCodePasswordUsable, api.claimSetupCode,
  ]) {
    vi.mocked(fn).mockReset();
  }
  vi.mocked(api.passwordPrelogin).mockResolvedValue({ salt: SALT, kdf: KDF });
  vi.mocked(api.passwordVaultStatus).mockResolvedValue({ epoch: 0, vault: true });
  vi.spyOn(DMKeyAccount.prototype, "start").mockImplementation(async function (this: DMKeyAccount) {
    this.mode = mode;
  });
  vi.spyOn(DMKeyAccount.prototype, "prepareKeyChange").mockResolvedValue(NEW_KEY);
  vi.spyOn(DMKeyAccount.prototype, "prepareSetup").mockResolvedValue(NEW_KEY);
  useAuthStore.setState({ user: riley });
});

afterEach(() => {
  // Before the dialog is unmounted: under act, as anything that changes what it shows.
  act(() => useCryptoStore.getState().reset());
  vi.restoreAllMocks();
});

describe("removing a computer and starting over", () => {
  let removeDevice: MockInstance<DMKeyAccount["removeDevice"]>;
  let startOver: MockInstance<DMKeyAccount["startOver"]>;

  beforeEach(async () => {
    removeDevice = vi.spyOn(DMKeyAccount.prototype, "removeDevice").mockResolvedValue(NEXT_V);
    startOver = vi.spyOn(DMKeyAccount.prototype, "startOver").mockResolvedValue(NEXT_V);
    vi.spyOn(DMKeyAccount.prototype, "preparedVaultKey", "get").mockReturnValue(NEXT_V);
    vi.mocked(api.passwordVaultReplace).mockResolvedValue({ epoch: 0 });
    mode = "ready";
    await useCryptoStore.getState().initialize();
  });

  it("removing: says what it does, takes the password, puts the new vault key in the vault, and removes it with the grant", async () => {
    vi.mocked(api.passwordConfirm)
      .mockRejectedValueOnce(new ApiError(401, { error: "invalid", reason: "invalid" }))
      .mockResolvedValue({ vault: { dmVault: await vaultFor(V, PASSWORD), epoch: 0 }, grant: "grant-remove" });
    act(() => useCryptoStore.getState().openChange({ kind: "remove", deviceId: "d-old", deviceName: "Old laptop" }));
    render(<KeyChangeDialog />);
    expect(heading()).toBe("Remove Old laptop?");
    expect(dialogText()).toContain("can't open your messages again without your password");
    expect(input("Your password").type).toBe("password");

    await type("Your password", "not it at all");
    await click("Remove computer");
    await until(() => expect(alertText()).toBe("That password isn't right."));
    expect(removeDevice).not.toHaveBeenCalled();

    await type("Your password", PASSWORD);
    await click("Remove computer");
    await until(() => expect(useCryptoStore.getState().change).toBeNull());
    expect(api.passwordConfirm).toHaveBeenLastCalledWith({
      authKey: (await fakeKeys(PASSWORD, SALT)).authKey, binding: { action: "remove", deviceId: "d-old", keyId: NEW_KEY },
    });
    expect(await openFor(vi.mocked(api.passwordVaultReplace).mock.calls[0][0].dmVault, PASSWORD, SALT)).toBe(NEXT_V);
    expect(removeDevice).toHaveBeenCalledWith("d-old", "grant-remove");
    expect(useCryptoStore.getState().change).toBeNull();
  });

  it("starting over: says plainly what is lost, and starts over once the password confirms it", async () => {
    vi.mocked(api.passwordConfirm).mockResolvedValue({ vault: { dmVault: await vaultFor(V, PASSWORD), epoch: 0 }, grant: "grant-start-over" });
    act(() => useCryptoStore.getState().openChange({ kind: "start-over" }));
    render(<KeyChangeDialog />);
    expect(heading()).toBe("Start over?");
    expect(dialogText()).toContain("Flux signs you out everywhere else. Messages none of your other computers has are lost.");
    await type("Your password", PASSWORD);
    await click("Start over");
    await until(() => expect(useCryptoStore.getState().change).toBeNull());
    expect(api.passwordConfirm).toHaveBeenCalledWith({ authKey: (await fakeKeys(PASSWORD, SALT)).authKey, binding: { action: "start-over", keyId: NEW_KEY } });
    expect(await openFor(vi.mocked(api.passwordVaultReplace).mock.calls[0][0].dmVault, PASSWORD, SALT)).toBe(NEXT_V);
    expect(startOver).toHaveBeenCalledWith("grant-start-over");
  });
});

describe("choosing a first password, after joining with a code", () => {
  const TOKEN = "b".repeat(64);

  beforeEach(async () => {
    localStorage.setItem("flux-setup-code", JSON.stringify({ userId: "u-riley", passwordToken: TOKEN }));
    vi.mocked(api.setupCodePasswordUsable).mockResolvedValue({ usable: true });
    mode = "unset";
    await useCryptoStore.getState().initialize();
  });

  it("opens by itself, says what a password means, and refuses one the rules turn down before sending anything", async () => {
    render(<ChoosePasswordDialog />);
    expect(heading()).toBe("Choose your password");
    for (const risk of PASSWORD_RISKS) expect(dialogText()).toContain(risk);

    await type("New password", "short");
    await type("Repeat it", "short");
    await click("Choose password");
    expect(alertText()).toMatch(/^Use at least 12 characters/);

    await type("New password", "RayRayD forever and ever");
    await type("Repeat it", "RayRayD forever and ever");
    await click("Choose password");
    expect(alertText()).toBe("Don't use your name or email in your password.");

    await type("New password", PASSWORD);
    await type("Repeat it", `${PASSWORD}!`);
    await click("Choose password");
    expect(alertText()).toBe("The two passwords don't match.");
    expect(api.passwordFirst).not.toHaveBeenCalled();
  });

  it("chooses it, then sets the DM keys up with it, and closes", async () => {
    const setUp = vi.spyOn(DMKeyAccount.prototype, "setUp").mockResolvedValue();
    vi.mocked(api.passwordFirst).mockResolvedValue({});
    vi.mocked(api.passwordVault).mockResolvedValue({ epoch: 0 });
    vi.mocked(api.passwordConfirm).mockResolvedValue({ vault: { dmVault: null, epoch: 0 }, grant: "grant-setup" });
    render(<ChoosePasswordDialog />);
    await type("New password", PASSWORD);
    await type("Repeat it", PASSWORD);
    await click("Choose password");
    await until(() => expect(useCryptoStore.getState().choosing).toBe(false));
    const first = vi.mocked(api.passwordFirst).mock.calls[0][0];
    expect(first.authKey).toBe((await fakeKeys(PASSWORD, first.salt)).authKey);
    expect(setUp).toHaveBeenCalledWith(await openFor(vi.mocked(api.passwordVault).mock.calls[0][0].dmVault, PASSWORD, first.salt), "grant-setup");
    expect(useCryptoStore.getState()).toMatchObject({ choosing: false, needsPassword: false });
  });
});

describe("choosing a first password with a new setup code, after joining in 0.7 (no token here)", () => {
  const dm: DMChannel = { id: "dm-1", otherUser: { id: "u-maya", username: "maya", image: null }, createdAt: "" };
  const kept = () => JSON.parse(localStorage.getItem("flux-setup-code") ?? "null") as { userId: string; passwordToken: string } | null;
  /** Types into the code field, wherever it is (the panel's, or the dialog's). */
  async function typeCode(value: string) {
    const field = document.querySelector<HTMLInputElement>('input[aria-label="Your code"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  beforeEach(() => {
    vi.mocked(api.passwordVaultStatus).mockResolvedValue({ epoch: 0, vault: false, noPassword: true });
  });

  it("locked: the gate takes the code, Athion keeps a new token's commitment, and the dialog chooses the password with it", async () => {
    mode = "locked";
    await useCryptoStore.getState().initialize();
    useCryptoStore.setState({ receiveShares: async () => {} });
    render(<><DMKeysGate dm={dm}><div className="composer-stand-in" /></DMKeysGate><ChoosePasswordDialog /></>);
    expect(document.querySelector(".dm-keys-unlock")?.textContent).toContain("Choose a password to read your messages");
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    vi.mocked(api.claimSetupCode).mockRejectedValueOnce(new ApiError(404, { error: "That code isn't right. Check it and try again." }));
    await typeCode("5555 6666 7777");
    await until(() => expect(document.querySelector('[role="alert"]')?.textContent).toBe("That code isn't right. Check it and try again."));
    expect(kept()).toBeNull();

    vi.mocked(api.claimSetupCode).mockResolvedValue({ passwordToken: true });
    await typeCode("");
    await typeCode("4829 1305 7612");
    await until(() => expect(heading()).toBe("Choose your password"));
    const token = kept()!.passwordToken;
    expect(api.claimSetupCode).toHaveBeenLastCalledWith({ code: "482913057612", passwordToken: await sha256Hex(await sha256Hex(token)) });

    vi.mocked(api.passwordFirst).mockResolvedValue({});
    vi.mocked(api.passwordConfirm).mockResolvedValue({ vault: { dmVault: null, epoch: 0 } });
    await type("New password", PASSWORD);
    await type("Repeat it", PASSWORD);
    await click("Choose password");
    await until(() => expect(useCryptoStore.getState().choosing).toBe(false));
    const first = vi.mocked(api.passwordFirst).mock.calls[0][0];
    expect(first.passwordToken).toBe(await sha256Hex(token));
    expect(first.authKey).toBe((await fakeKeys(PASSWORD, first.salt)).authKey);
    // Then the DM keys, with the same keys: what a locked computer does with a password.
    expect(api.passwordConfirm).toHaveBeenCalledWith({ authKey: first.authKey });
    expect(kept()).toBeNull();
    expect(useCryptoStore.getState()).toMatchObject({ needsCode: false, needsPassword: false });
  });

  it("from Choose a password elsewhere (a notice, Settings): the dialog asks for the code first, then the password", async () => {
    mode = "unset";
    await useCryptoStore.getState().initialize();
    render(<ChoosePasswordDialog />);
    act(() => useCryptoStore.getState().openChoosePassword());
    expect(heading()).toBe("Choose your password");
    expect(dialogText()).toContain("Enter the setup code you were sent to choose one.");
    expect(document.querySelector('[role="dialog"] input[aria-label="New password"]')).toBeNull();
    vi.mocked(api.claimSetupCode).mockResolvedValue({ passwordToken: true });
    await typeCode("4829 1305 7612");
    await until(() => expect(input("New password")).toBeTruthy());
    for (const risk of PASSWORD_RISKS) expect(dialogText()).toContain(risk);
  });
});

describe("a new password", () => {
  it("takes the current one and the new one twice, says what a password means, and what changing it did", async () => {
    vi.mocked(api.passwordChange).mockResolvedValue({ epoch: 1 });
    vi.mocked(api.passwordVault).mockResolvedValue({ epoch: 1 });
    render(<ChangePasswordDialog open onClose={() => {}} />);
    expect(heading()).toBe("Change your password");
    for (const risk of PASSWORD_RISKS) expect(dialogText()).toContain(risk);
    await type("Current password", PASSWORD);
    await type("New password", NEXT);
    await type("Repeat it", NEXT);
    await click("Change password");
    await until(() => expect(heading()).toBe("Password changed"));
    expect(dialogText()).toContain("Flux signed you out on your other computers: sign in there with the new password");
    const sent = vi.mocked(api.passwordChange).mock.calls[0][0];
    expect(sent.authKey).toBe((await fakeKeys(NEXT, sent.salt)).authKey);
    expect(sent).not.toHaveProperty("dmVault");
  });

  it("a wrong current password says so", async () => {
    vi.mocked(api.passwordChange).mockRejectedValue(new ApiError(401, { error: "invalid", reason: "invalid" }));
    render(<ChangePasswordDialog open onClose={() => {}} />);
    await type("Current password", "not it at all");
    await type("New password", NEXT);
    await type("Repeat it", NEXT);
    await click("Change password");
    await until(() => expect(alertText()).toBe("Your current password isn't right."));
    expect(api.passwordVault).not.toHaveBeenCalled();
  });
});

describe("putting the keys back", () => {
  it("asks for the password when it changes the account's key back, and confirms exactly that change", async () => {
    mode = "ready";
    await useCryptoStore.getState().initialize();
    const change = { action: "start-over" as const, keyId: "k".repeat(43) };
    vi.spyOn(DMKeyAccount.prototype, "restoreChange").mockResolvedValue(change);
    const restoreServer = vi.spyOn(DMKeyAccount.prototype, "restoreServer").mockResolvedValue();
    vi.mocked(api.passwordConfirm).mockResolvedValue({ vault: { dmVault: null, epoch: 0 }, grant: "grant-restore" });
    render(<RestoreDialog />);
    act(() => useCryptoStore.getState().openRestore());
    await until(() => expect(input("Your password")).not.toBeNull());
    await type("Your password", PASSWORD);
    await click("Put mine back");
    await until(() => expect(useCryptoStore.getState().restore).toBeNull());
    expect(api.passwordConfirm).toHaveBeenCalledWith({ authKey: (await fakeKeys(PASSWORD, SALT)).authKey, binding: change });
    expect(restoreServer).toHaveBeenCalledWith("grant-restore");
    expect(useCryptoStore.getState().restore).toBeNull();
  });
});

describe("the new password, after a reset by email", () => {
  it("opens by itself on a computer that has the messages, says why, and moves the keys to the new vault with it", async () => {
    mode = "ready";
    const anchor = vi.spyOn(DMKeyAccount.prototype, "anchor").mockResolvedValue(true);
    // Another computer of the account already moved the keys to the new vault: this one takes it in.
    vi.spyOn(DMKeyAccount.prototype, "sealedWith").mockResolvedValue(true);
    vi.mocked(api.passwordVaultStatus).mockResolvedValue({ epoch: 1, vault: true });
    render(<ResetPasswordDialog />);
    await act(async () => useCryptoStore.getState().initialize());
    expect(heading()).toBe("Your password changed");
    expect(dialogText()).toContain("this computer has your messages, and moves them to it so your other computers can open them");
    expect(dialogText()).toContain("Until then, don't reinstall Flux or clear its data on this computer.");
    vi.mocked(api.passwordConfirm).mockResolvedValue({ vault: { dmVault: await vaultFor(V, PASSWORD), epoch: 1 } });
    await type("Password", PASSWORD);
    await click("Continue");
    await until(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
    expect(anchor).toHaveBeenCalledWith(V);
    expect(useCryptoStore.getState().resetByEmail).toBe(false);
  });

  it("closed, it doesn't open again for the same reset; the notices go on asking", async () => {
    mode = "ready";
    vi.mocked(api.passwordVaultStatus).mockResolvedValue({ epoch: 1, vault: false });
    render(<ResetPasswordDialog />);
    await act(async () => useCryptoStore.getState().initialize());
    expect(heading()).toBe("Your password changed");
    act(() => document.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label="Close"]')!.click());
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => useCryptoStore.getState().initialize());
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(useCryptoStore.getState().resetByEmail).toBe(true);
  });
});
