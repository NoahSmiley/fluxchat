// The Athion password and the DM keys (docs/E2EE.md, "The password"): signing in with it finishes
// the keys with the same keys, by the account's mode; entering it on a computer signed in without
// it; key changes confirmed with it; a first password for someone who joined with a code; a new
// password, which seals the vault again; and a reset by email, which a computer holding the keys
// learns of and asks the new password for. The account is a stand-in: its own tests are in
// src/lib/dm-keys.
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import * as api from "@/lib/api/index.js";
import { ApiError } from "@/lib/api/base.js";
import { ApprovalNeeded, DMKeyAccount, type DMKeyMode } from "@/lib/dm-keys/account.js";
import { derivePasswordKeys } from "@/lib/password/derive.js";
import { sha256Hex } from "@/lib/setup-code.js";
import { SESSION_ENDED_TEXT, useAuthStore } from "@/stores/auth.js";
import { useCryptoStore } from "@/stores/crypto.js";
import { fakeKeys, KDF, openFor, SALT, vaultFor } from "./password-fakes.js";

vi.mock("@/lib/password/derive.js", async (original) => {
  const { fakeKeys: fake } = await import("./password-fakes.js");
  return { ...(await original<typeof import("@/lib/password/derive.js")>()), derivePasswordKeys: vi.fn(fake) };
});
vi.mock("@/lib/api/index.js", async (original) => ({
  ...(await original<typeof import("@/lib/api/index.js")>()),
  getSession: vi.fn(async () => null),
  passwordPrelogin: vi.fn(),
  passwordLogin: vi.fn(),
  passwordConfirm: vi.fn(),
  passwordVault: vi.fn(),
  passwordVaultReplace: vi.fn(),
  passwordChange: vi.fn(),
  passwordFirst: vi.fn(),
  passwordVaultStatus: vi.fn(),
  setupCodePasswordUsable: vi.fn(),
}));

const PASSWORD = "correct horse battery staple";
const noah = { id: "u-noah", email: "noah@example.com", username: "noah" };
/** The vault key the account's vault holds, and the one the backup is sealed with. */
const V = `${"v".repeat(42)}s`;
const NEW_KEY = "n".repeat(43);
/** The vault key a key change makes with its new account key (prepareKeyChange). */
const NEXT_V = `${"x".repeat(42)}w`;
const initial = useCryptoStore.getState();

let mode: DMKeyMode;
let setUp: MockInstance<DMKeyAccount["setUp"]>;
let unlock: MockInstance<DMKeyAccount["unlock"]>;
let anchor: MockInstance<DMKeyAccount["anchor"]>;

const confirmations = () => vi.mocked(api.passwordConfirm).mock.calls.map(([body]) => body);
const authKey = async () => (await fakeKeys(PASSWORD, SALT)).authKey;

/** Signs in with the password, then starts the DM keys as the gateway's connection does. */
async function signInAndStart(vault: api.DmVault) {
  vi.mocked(api.passwordLogin).mockResolvedValue({ user: noah, token: "session", vault });
  expect(await useAuthStore.getState().passwordSignIn("noah", PASSWORD)).toBe(true);
  await useCryptoStore.getState().initialize();
}

beforeEach(() => {
  Object.assign(globalThis, { indexedDB: new IDBFactory() });
  localStorage.clear();
  useAuthStore.setState({ user: null, error: null, upgrade: false, signingIn: false });
  useCryptoStore.getState().reset();
  useCryptoStore.setState(initial, true);
  for (const fn of [
    api.passwordPrelogin, api.passwordLogin, api.passwordConfirm, api.passwordVault, api.passwordVaultReplace, api.passwordChange, api.passwordFirst,
    api.passwordVaultStatus, api.setupCodePasswordUsable,
  ]) {
    vi.mocked(fn).mockReset();
  }
  vi.mocked(api.passwordVaultStatus).mockResolvedValue({ epoch: 0, vault: true });
  vi.mocked(derivePasswordKeys).mockClear();
  vi.mocked(api.passwordPrelogin).mockResolvedValue({ salt: SALT, kdf: KDF });
  vi.mocked(api.getSession).mockResolvedValue(noah);
  mode = "unset";
  vi.spyOn(DMKeyAccount.prototype, "start").mockImplementation(async function (this: DMKeyAccount) {
    this.mode = mode;
  });
  setUp = vi.spyOn(DMKeyAccount.prototype, "setUp").mockResolvedValue();
  unlock = vi.spyOn(DMKeyAccount.prototype, "unlock").mockResolvedValue({ ok: true });
  anchor = vi.spyOn(DMKeyAccount.prototype, "anchor").mockResolvedValue(true);
  vi.spyOn(DMKeyAccount.prototype, "prepareSetup").mockResolvedValue(NEW_KEY);
  vi.spyOn(DMKeyAccount.prototype, "prepareKeyChange").mockResolvedValue(NEW_KEY);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("signing in with the password finishes the DM keys with the same keys", () => {
  it("unset: makes the vault, confirms the setup with the password's key, and sets up with V", async () => {
    vi.mocked(api.passwordVault).mockResolvedValue({ epoch: 0 });
    vi.mocked(api.passwordConfirm).mockImplementation(async (body) => {
      // The vault the app just made.
      const made = vi.mocked(api.passwordVault).mock.calls[0]?.[0].dmVault ?? null;
      return { vault: { dmVault: made, epoch: 0 }, grant: body.binding ? "grant-setup" : undefined };
    });
    mode = "unset";
    await signInAndStart({ dmVault: null, epoch: 0 });

    // The password was worked out once, for signing in, and not asked for again.
    expect(api.passwordPrelogin).toHaveBeenCalledTimes(1);
    expect(derivePasswordKeys).toHaveBeenCalledTimes(1);
    const made = vi.mocked(api.passwordVault).mock.calls[0][0];
    expect(made.authKey).toBe(await authKey());
    expect(made.epoch).toBe(0);
    const vaultKey = await openFor(made.dmVault, PASSWORD, SALT);
    expect(confirmations()).toContainEqual({ authKey: await authKey(), binding: { action: "setup", keyId: NEW_KEY } });
    expect(setUp).toHaveBeenCalledWith(vaultKey, "grant-setup");
    expect(useCryptoStore.getState()).toMatchObject({ stuck: false, finishing: false });
  });

  it("unset, another computer made the vault first: its V is used", async () => {
    const theirs = await vaultFor(V, PASSWORD);
    vi.mocked(api.passwordVault).mockRejectedValue(new ApiError(409, { error: "exists", reason: "exists" }));
    let first = true;
    vi.mocked(api.passwordConfirm).mockImplementation(async (body) => {
      // The first confirmation (with the binding) ran before the race was lost.
      const vault = first ? { dmVault: null, epoch: 0 } : { dmVault: theirs, epoch: 0 };
      first = false;
      return { vault, grant: body.binding ? "grant-setup" : undefined };
    });
    await signInAndStart({ dmVault: null, epoch: 0 });
    expect(setUp).toHaveBeenCalledWith(V, "grant-setup");
  });

  it("locked: opens the vault and unlocks with its V", async () => {
    mode = "locked";
    await signInAndStart({ dmVault: await vaultFor(V, PASSWORD), epoch: 0 });
    expect(unlock).toHaveBeenCalledWith(V);
    expect(api.passwordConfirm).not.toHaveBeenCalled();
    expect(useCryptoStore.getState().stuck).toBe(false);
  });

  it("locked, no vault yet: stuck, with nothing tried", async () => {
    mode = "locked";
    await signInAndStart({ dmVault: null, epoch: 0 });
    expect(unlock).not.toHaveBeenCalled();
    expect(api.passwordVault).not.toHaveBeenCalled();
    expect(useCryptoStore.getState()).toMatchObject({ mode: "locked", stuck: true, finishing: false });
  });

  it("locked, the vault's V doesn't open the latest backup (a reset by email, an unmoved recovery key): stuck", async () => {
    mode = "locked";
    unlock.mockResolvedValue({ ok: false, reason: "mismatch" });
    await signInAndStart({ dmVault: await vaultFor(V, PASSWORD), epoch: 2 });
    expect(unlock).toHaveBeenCalledWith(V);
    expect(useCryptoStore.getState().stuck).toBe(true);
  });

  it("ready: seals the backup with the vault's V where it isn't yet (anchor)", async () => {
    mode = "ready";
    await signInAndStart({ dmVault: await vaultFor(V, PASSWORD), epoch: 0 });
    expect(anchor).toHaveBeenCalledWith(V);
    expect(unlock).not.toHaveBeenCalled();
    expect(api.passwordVault).not.toHaveBeenCalled();
  });

  it("ready, no vault (moving from a recovery key, or after a reset by email): a new V, its vault, then anchor", async () => {
    mode = "ready";
    vi.mocked(api.passwordVault).mockResolvedValue({ epoch: 3 });
    await signInAndStart({ dmVault: null, epoch: 3 });
    const made = vi.mocked(api.passwordVault).mock.calls[0][0];
    expect(made.epoch).toBe(3);
    expect(anchor).toHaveBeenCalledWith(await openFor(made.dmVault, PASSWORD, SALT));
  });

  it("ready, after another computer started over (a version it couldn't trust): takes it in with V first", async () => {
    vi.mocked(DMKeyAccount.prototype.start).mockImplementation(async function (this: DMKeyAccount) {
      this.mode = "ready";
      this.alert = "untrusted-backup";
    });
    await signInAndStart({ dmVault: await vaultFor(V, PASSWORD), epoch: 0 });
    expect(unlock).toHaveBeenCalledWith(V);
    expect(anchor).not.toHaveBeenCalled();
  });

  it("drops the keys once used: a second start finishes nothing", async () => {
    mode = "ready";
    await signInAndStart({ dmVault: await vaultFor(V, PASSWORD), epoch: 0 });
    await useCryptoStore.getState().initialize();
    expect(anchor).toHaveBeenCalledTimes(1);
    expect(derivePasswordKeys).toHaveBeenCalledTimes(1);
  });
});

describe("entering the password on a computer signed in without it", () => {
  beforeEach(() => {
    useAuthStore.setState({ user: noah });
  });

  it("asks Athion for the salt by the account's email, confirms, and unlocks", async () => {
    mode = "locked";
    await useCryptoStore.getState().initialize();
    vi.mocked(api.passwordConfirm).mockResolvedValue({ vault: { dmVault: await vaultFor(V, PASSWORD), epoch: 0 } });
    expect(await useCryptoStore.getState().enterPassword(PASSWORD)).toBeNull();
    expect(api.passwordPrelogin).toHaveBeenCalledWith("noah@example.com");
    expect(confirmations()).toEqual([{ authKey: await authKey() }]);
    expect(unlock).toHaveBeenCalledWith(V);
  });

  it("a wrong password says so, and nothing is unlocked", async () => {
    mode = "locked";
    await useCryptoStore.getState().initialize();
    vi.mocked(api.passwordConfirm).mockRejectedValue(new ApiError(401, { error: "invalid", reason: "invalid" }));
    expect(await useCryptoStore.getState().enterPassword("not it at all")).toBe("That password isn't right.");
    expect(unlock).not.toHaveBeenCalled();
  });

  it("a ready computer still on a recovery key moves to the password (flow E)", async () => {
    mode = "ready";
    vi.spyOn(DMKeyAccount.prototype, "onRecoveryKey", "get").mockReturnValue(true);
    await useCryptoStore.getState().initialize();
    expect(useCryptoStore.getState().onRecoveryKey).toBe(true);
    vi.mocked(api.passwordConfirm).mockResolvedValue({ vault: { dmVault: null, epoch: 0 } });
    vi.mocked(api.passwordVault).mockResolvedValue({ epoch: 0 });
    expect(await useCryptoStore.getState().enterPassword(PASSWORD)).toBeNull();
    const made = vi.mocked(api.passwordVault).mock.calls[0][0];
    expect(anchor).toHaveBeenCalledWith(await openFor(made.dmVault, PASSWORD, SALT));
  });
});

describe("key changes confirmed with the password", () => {
  let removeDevice: MockInstance<DMKeyAccount["removeDevice"]>;
  let startOver: MockInstance<DMKeyAccount["startOver"]>;

  beforeEach(async () => {
    useAuthStore.setState({ user: noah });
    removeDevice = vi.spyOn(DMKeyAccount.prototype, "removeDevice").mockResolvedValue(NEXT_V);
    startOver = vi.spyOn(DMKeyAccount.prototype, "startOver").mockResolvedValue(NEXT_V);
    vi.spyOn(DMKeyAccount.prototype, "preparedVaultKey", "get").mockReturnValue(NEXT_V);
    vi.mocked(api.passwordVaultReplace).mockResolvedValue({ epoch: 0 });
  });

  it("removing a computer: the binding names it and the new key; the new vault key replaces V in the vault, then the change", async () => {
    mode = "ready";
    await useCryptoStore.getState().initialize();
    const dmVault = await vaultFor(V, PASSWORD);
    vi.mocked(api.passwordConfirm).mockResolvedValue({ vault: { dmVault, epoch: 0 }, grant: "grant-remove" });
    useCryptoStore.getState().openChange({ kind: "remove", deviceId: "d-old", deviceName: "Old laptop" });
    await useCryptoStore.getState().confirmChange(PASSWORD);
    expect(confirmations()).toEqual([{ authKey: await authKey(), binding: { action: "remove", deviceId: "d-old", keyId: NEW_KEY } }]);
    const replaced = vi.mocked(api.passwordVaultReplace).mock.calls[0][0];
    expect({ authKey: replaced.authKey, current: replaced.current }).toEqual({ authKey: await authKey(), current: dmVault });
    expect(await openFor(replaced.dmVault, PASSWORD, SALT)).toBe(NEXT_V);
    expect(vi.mocked(api.passwordVaultReplace).mock.invocationCallOrder[0]).toBeLessThan(removeDevice.mock.invocationCallOrder[0]);
    expect(removeDevice).toHaveBeenCalledWith("d-old", "grant-remove");
    expect(anchor).not.toHaveBeenCalled();
    expect(useCryptoStore.getState().change).toBeNull();
  });

  it("a change that fails after the vault was replaced: the old vault goes back; failing that, the keys move to the new one", async () => {
    mode = "ready";
    await useCryptoStore.getState().initialize();
    vi.spyOn(DMKeyAccount.prototype, "sealedWith").mockResolvedValue(false);
    const dmVault = await vaultFor(V, PASSWORD);
    vi.mocked(api.passwordConfirm).mockResolvedValue({ vault: { dmVault, epoch: 0 }, grant: "grant-remove" });
    removeDevice.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    useCryptoStore.getState().openChange({ kind: "remove", deviceId: "d-old", deviceName: "Old laptop" });
    await useCryptoStore.getState().confirmChange(PASSWORD);
    const [put, back] = vi.mocked(api.passwordVaultReplace).mock.calls.map(([body]) => body);
    expect(back).toEqual({ authKey: await authKey(), dmVault, current: put.dmVault });
    expect(anchor).not.toHaveBeenCalled();
    expect(useCryptoStore.getState().change).toMatchObject({ busy: false, error: "Can't reach the server. Check your connection and try again." });

    // Again, and putting the old vault back fails too: this computer seals its keys with the new one.
    vi.mocked(api.passwordVaultReplace).mockResolvedValueOnce({ epoch: 0 }).mockRejectedValueOnce(new TypeError("Failed to fetch"));
    removeDevice.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await useCryptoStore.getState().confirmChange(PASSWORD);
    expect(anchor).toHaveBeenCalledWith(NEXT_V);
  });

  it("a change whose answer was lost but which landed keeps the new vault", async () => {
    mode = "ready";
    await useCryptoStore.getState().initialize();
    vi.spyOn(DMKeyAccount.prototype, "sealedWith").mockResolvedValue(true);
    vi.mocked(api.passwordConfirm).mockResolvedValue({ vault: { dmVault: await vaultFor(V, PASSWORD), epoch: 0 }, grant: "grant-remove" });
    removeDevice.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    useCryptoStore.getState().openChange({ kind: "remove", deviceId: "d-old", deviceName: "Old laptop" });
    await useCryptoStore.getState().confirmChange(PASSWORD);
    expect(api.passwordVaultReplace).toHaveBeenCalledTimes(1);
    expect(anchor).not.toHaveBeenCalled();
  });

  it("a vault another computer replaced meanwhile: nothing changes, and it says so", async () => {
    mode = "ready";
    await useCryptoStore.getState().initialize();
    vi.mocked(api.passwordConfirm).mockResolvedValue({ vault: { dmVault: await vaultFor(V, PASSWORD), epoch: 0 }, grant: "grant-remove" });
    vi.mocked(api.passwordVaultReplace).mockRejectedValue(new ApiError(409, { error: "The vault changed", reason: "changed", epoch: 0 }));
    useCryptoStore.getState().openChange({ kind: "remove", deviceId: "d-old", deviceName: "Old laptop" });
    await useCryptoStore.getState().confirmChange(PASSWORD);
    expect(removeDevice).not.toHaveBeenCalled();
    expect(anchor).not.toHaveBeenCalled();
    expect(useCryptoStore.getState().change).toMatchObject({ busy: false, error: "The vault changed" });
  });

  it("a wrong password keeps the dialog open, saying so, and changes nothing", async () => {
    mode = "ready";
    await useCryptoStore.getState().initialize();
    vi.mocked(api.passwordConfirm).mockRejectedValue(new ApiError(401, { error: "invalid", reason: "invalid" }));
    useCryptoStore.getState().openChange({ kind: "remove", deviceId: "d-old", deviceName: "Old laptop" });
    await useCryptoStore.getState().confirmChange("not it at all");
    expect(useCryptoStore.getState().change).toMatchObject({ busy: false, error: "That password isn't right." });
    expect(removeDevice).not.toHaveBeenCalled();
  });

  it("starting over with no vault: the new vault key is the account's first vault, then the start over; stuck no more", async () => {
    mode = "locked";
    await signInAndStart({ dmVault: null, epoch: 1 });
    expect(useCryptoStore.getState().stuck).toBe(true);
    vi.mocked(api.passwordConfirm).mockResolvedValue({ vault: { dmVault: null, epoch: 1 }, grant: "grant-start-over" });
    vi.mocked(api.passwordVault).mockResolvedValue({ epoch: 1 });
    useCryptoStore.getState().openChange({ kind: "start-over" });
    await useCryptoStore.getState().confirmChange(PASSWORD);
    expect(confirmations()).toEqual([{ authKey: await authKey(), binding: { action: "start-over", keyId: NEW_KEY } }]);
    const made = vi.mocked(api.passwordVault).mock.calls[0][0];
    expect(made.epoch).toBe(1);
    expect(await openFor(made.dmVault, PASSWORD, SALT)).toBe(NEXT_V);
    expect(startOver).toHaveBeenCalledWith("grant-start-over");
    expect(useCryptoStore.getState()).toMatchObject({ stuck: false, change: null });
  });

  it("starting over with a vault replaces its V with the new vault key", async () => {
    mode = "locked";
    await useCryptoStore.getState().initialize();
    vi.mocked(api.passwordConfirm).mockResolvedValue({ vault: { dmVault: await vaultFor(V, PASSWORD), epoch: 0 }, grant: "g" });
    useCryptoStore.getState().openChange({ kind: "start-over" });
    await useCryptoStore.getState().confirmChange(PASSWORD);
    expect(await openFor(vi.mocked(api.passwordVaultReplace).mock.calls[0][0].dmVault, PASSWORD, SALT)).toBe(NEXT_V);
    expect(startOver).toHaveBeenCalledWith("g");
    expect(api.passwordVault).not.toHaveBeenCalled();
  });

  it("a grant that ran out is asked for again with the same keys, and the change finishes", async () => {
    mode = "ready";
    await useCryptoStore.getState().initialize();
    // The second confirmation finds the new vault key in the vault already: it isn't put again.
    vi.mocked(api.passwordConfirm)
      .mockResolvedValueOnce({ vault: { dmVault: await vaultFor(V, PASSWORD), epoch: 0 }, grant: "grant-1" })
      .mockResolvedValueOnce({ vault: { dmVault: await vaultFor(NEXT_V, PASSWORD), epoch: 0 }, grant: "grant-2" });
    removeDevice.mockRejectedValueOnce(new ApprovalNeeded());
    useCryptoStore.getState().openChange({ kind: "remove", deviceId: "d-old", deviceName: "Old laptop" });
    await useCryptoStore.getState().confirmChange(PASSWORD);
    expect(removeDevice.mock.calls.map((call) => call[1])).toEqual(["grant-1", "grant-2"]);
    expect(api.passwordVaultReplace).toHaveBeenCalledTimes(1);
    expect(derivePasswordKeys).toHaveBeenCalledTimes(1);
    expect(useCryptoStore.getState().change).toBeNull();
  });

  it("Put mine back asks for the password only when the account key differs, and confirms that change", async () => {
    mode = "ready";
    await useCryptoStore.getState().initialize();
    const change = { action: "start-over" as const, keyId: "k".repeat(43) };
    vi.spyOn(DMKeyAccount.prototype, "restoreChange").mockResolvedValue(change);
    const restoreServer = vi.spyOn(DMKeyAccount.prototype, "restoreServer").mockResolvedValue();
    vi.mocked(api.passwordConfirm).mockResolvedValue({ vault: { dmVault: null, epoch: 0 }, grant: "grant-restore" });
    useCryptoStore.getState().openRestore();
    await vi.waitFor(() => expect(useCryptoStore.getState().restore).toEqual({ step: "ask", password: true, error: null }));
    await useCryptoStore.getState().restoreServer(PASSWORD);
    expect(confirmations()).toEqual([{ authKey: await authKey(), binding: change }]);
    expect(restoreServer).toHaveBeenCalledWith("grant-restore");
    expect(useCryptoStore.getState().restore).toBeNull();
  });

  it("Put mine back with the same account key needs no password", async () => {
    mode = "ready";
    await useCryptoStore.getState().initialize();
    vi.spyOn(DMKeyAccount.prototype, "restoreChange").mockResolvedValue(null);
    const restoreServer = vi.spyOn(DMKeyAccount.prototype, "restoreServer").mockResolvedValue();
    useCryptoStore.getState().openRestore();
    await vi.waitFor(() => expect(useCryptoStore.getState().restore).toEqual({ step: "ask", password: false, error: null }));
    await useCryptoStore.getState().restoreServer();
    expect(restoreServer).toHaveBeenCalledWith();
    expect(api.passwordConfirm).not.toHaveBeenCalled();
  });
});

describe("a first password, for someone who joined with a code", () => {
  const TOKEN = "b".repeat(64);
  const riley = { id: "u-riley", email: "riley@example.com", username: "RayRayD" };

  beforeEach(() => {
    localStorage.setItem("flux-setup-code", JSON.stringify({ userId: "u-riley", passwordToken: TOKEN }));
    useAuthStore.setState({ user: riley });
    vi.mocked(api.setupCodePasswordUsable).mockResolvedValue({ usable: true });
  });

  it("is asked for as soon as the DM keys start, while Athion still takes the token", async () => {
    await useCryptoStore.getState().initialize();
    expect(useCryptoStore.getState()).toMatchObject({ needsPassword: true, choosing: true });
    // Only the commitment: the credential that chooses the password isn't sent before.
    expect(api.setupCodePasswordUsable).toHaveBeenCalledWith(await sha256Hex(await sha256Hex(TOKEN)));
  });

  it("refuses a password the rules turn down, sending nothing", async () => {
    await useCryptoStore.getState().initialize();
    expect(await useCryptoStore.getState().choosePassword("short")).toMatch(/^Use at least 12 characters/);
    expect(await useCryptoStore.getState().choosePassword("rayrayd and some more")).toBe("Don't use your name or email in your password.");
    expect(await useCryptoStore.getState().choosePassword("passwordpassword")).toMatch(/common|pattern/);
    expect(api.passwordFirst).not.toHaveBeenCalled();
    expect(derivePasswordKeys).not.toHaveBeenCalled();
  });

  it("sends the token's hash and the new password's authKey, with a new salt at the issued cost; then sets up with it", async () => {
    mode = "unset";
    await useCryptoStore.getState().initialize();
    vi.mocked(api.passwordFirst).mockResolvedValue({});
    vi.mocked(api.passwordVault).mockResolvedValue({ epoch: 0 });
    vi.mocked(api.passwordConfirm).mockResolvedValue({ vault: { dmVault: null, epoch: 0 }, grant: "grant-setup" });
    expect(await useCryptoStore.getState().choosePassword(PASSWORD)).toBeNull();

    const first = vi.mocked(api.passwordFirst).mock.calls[0][0];
    expect(first.passwordToken).toBe(await sha256Hex(TOKEN));
    expect(first.kdf).toEqual(KDF);
    expect(first.salt).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(first.authKey).toBe((await fakeKeys(PASSWORD, first.salt)).authKey);
    // Nothing for athion.me's own sign-in: what Flux relays doesn't set it (it is set there).
    expect(first).not.toHaveProperty("webKeyHash");
    // The DM keys straight after, with the same keys: setting up confirmed by that password.
    expect(confirmations()).toContainEqual({ authKey: first.authKey, binding: { action: "setup", keyId: NEW_KEY } });
    const made = vi.mocked(api.passwordVault).mock.calls[0][0];
    expect(setUp).toHaveBeenCalledWith(await openFor(made.dmVault, PASSWORD, first.salt), "grant-setup");
    expect(useCryptoStore.getState()).toMatchObject({ needsPassword: false, choosing: false });
    expect(localStorage.getItem("flux-setup-code")).toBeNull();
  });

  it("an account that has a password already: the token is forgotten, and Flux asks for that password instead", async () => {
    await useCryptoStore.getState().initialize();
    vi.mocked(api.passwordFirst).mockRejectedValue(new ApiError(409, { error: "has", reason: "has_password" }));
    expect(await useCryptoStore.getState().choosePassword(PASSWORD)).toMatch(/already has a password/);
    expect(useCryptoStore.getState().needsPassword).toBe(false);
    expect(localStorage.getItem("flux-setup-code")).toBeNull();
  });
});

describe("a new password", () => {
  beforeEach(() => {
    useAuthStore.setState({ user: noah });
  });

  it("sends the new keys only, no vault: Athion drops it; this computer, holding the keys, makes a new V for the new password at once", async () => {
    mode = "ready";
    await useCryptoStore.getState().initialize();
    vi.mocked(api.passwordChange).mockResolvedValue({ epoch: 3 });
    vi.mocked(api.passwordVault).mockResolvedValue({ epoch: 3 });
    const next = "a new and longer pass phrase";
    expect(await useCryptoStore.getState().changePassword(PASSWORD, next)).toBeNull();

    const sent = vi.mocked(api.passwordChange).mock.calls[0][0];
    expect(sent.oldAuthKey).toBe(await authKey());
    expect(sent.kdf).toEqual(KDF);
    expect(sent.salt).not.toBe(SALT);
    expect(sent).toEqual({ oldAuthKey: sent.oldAuthKey, salt: sent.salt, kdf: KDF, ...(({ authKey, webKeyHash }) => ({ authKey, webKeyHash }))(await fakeKeys(next, sent.salt)) });
    // A new V, made and sealed with the new password at the new epoch, which the keys move to.
    const made = vi.mocked(api.passwordVault).mock.calls[0][0];
    expect(made.epoch).toBe(3);
    const newV = await openFor(made.dmVault, next, sent.salt);
    expect(newV).not.toBe(V);
    expect(anchor).toHaveBeenCalledWith(newV);
    expect(useCryptoStore.getState().resetByEmail).toBe(false);
  });

  it("on a computer without the keys, only the password changes: the computers that have them are asked", async () => {
    mode = "locked";
    await useCryptoStore.getState().initialize();
    vi.mocked(api.passwordChange).mockResolvedValue({ epoch: 4 });
    expect(await useCryptoStore.getState().changePassword(PASSWORD, "a new and longer pass phrase")).toBeNull();
    expect(api.passwordVault).not.toHaveBeenCalled();
    expect(anchor).not.toHaveBeenCalled();
  });

  it("a wrong current password says so and changes nothing; a new one the rules turn down isn't tried", async () => {
    vi.mocked(api.passwordChange).mockRejectedValueOnce(new ApiError(401, { error: "invalid", reason: "invalid" }));
    expect(await useCryptoStore.getState().changePassword("not it at all", "a new and longer pass phrase")).toBe("Your current password isn't right.");
    expect(await useCryptoStore.getState().changePassword(PASSWORD, "noah's password")).toBe("Don't use your name or email in your password.");
    expect(api.passwordChange).toHaveBeenCalledTimes(1);
    expect(api.passwordVault).not.toHaveBeenCalled();
  });
});

describe("a reset by email, on a computer that has the messages", () => {
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  beforeEach(() => {
    useAuthStore.setState({ user: noah });
    mode = "ready";
  });

  it("slept through it: asks for the new password when it starts, which moves its keys to the new vault; then asks no more", async () => {
    vi.mocked(api.passwordVaultStatus).mockResolvedValue({ epoch: 1, vault: false });
    await useCryptoStore.getState().initialize();
    expect(useCryptoStore.getState()).toMatchObject({ resetByEmail: true, resetAsk: true });
    vi.mocked(api.passwordConfirm).mockResolvedValue({ vault: { dmVault: null, epoch: 1 } });
    vi.mocked(api.passwordVault).mockResolvedValue({ epoch: 1 });
    expect(await useCryptoStore.getState().enterPassword(PASSWORD)).toBeNull();
    const made = vi.mocked(api.passwordVault).mock.calls[0][0];
    expect(made.epoch).toBe(1);
    expect(anchor).toHaveBeenCalledWith(await openFor(made.dmVault, PASSWORD, SALT));
    expect(useCryptoStore.getState()).toMatchObject({ resetByEmail: false, resetAsk: false });
    // Started again (the same computer), it doesn't ask again.
    useCryptoStore.getState().reset();
    await useCryptoStore.getState().initialize();
    expect(useCryptoStore.getState().resetByEmail).toBe(false);
  });

  it("signing in with the new password is entering it: no question after", async () => {
    useAuthStore.setState({ user: null });
    vi.mocked(api.passwordVaultStatus).mockResolvedValue({ epoch: 2, vault: true });
    await signInAndStart({ dmVault: await vaultFor(V, PASSWORD), epoch: 2 });
    expect(anchor).toHaveBeenCalledWith(V);
    expect(useCryptoStore.getState()).toMatchObject({ resetByEmail: false, resetAsk: false });
  });

  it("a reset after the password was entered here still asks: the epoch kept is the one it was entered at", async () => {
    useAuthStore.setState({ user: null });
    vi.mocked(api.passwordVaultStatus).mockResolvedValue({ epoch: 3, vault: false });
    await signInAndStart({ dmVault: await vaultFor(V, PASSWORD), epoch: 2 });
    expect(useCryptoStore.getState().resetByEmail).toBe(true);
  });

  it("isn't asked of a computer without the keys (nothing of the account's is only there); it checks only that its session lives", async () => {
    mode = "locked";
    vi.mocked(api.passwordVaultStatus).mockResolvedValue({ epoch: 1, vault: false });
    await useCryptoStore.getState().initialize();
    expect(api.passwordVaultStatus).toHaveBeenCalledTimes(1);
    expect(useCryptoStore.getState()).toMatchObject({ resetByEmail: false, resetAsk: false });
  });

  it("a session the server ended (the password changed): signed out here, told why, and the keys stay", async () => {
    const deleted = vi.spyOn(indexedDB, "deleteDatabase");
    vi.mocked(api.passwordVaultStatus).mockRejectedValue(new ApiError(401, { error: "Signed out", reason: "password_changed" }));
    localStorage.setItem("flux-session-token", "session");
    await useCryptoStore.getState().initialize();
    expect(useAuthStore.getState()).toMatchObject({ user: null, error: SESSION_ENDED_TEXT });
    expect(localStorage.getItem("flux-session-token")).toBeNull();
    expect(deleted).not.toHaveBeenCalled();
  });

  it("no answer about the vault (a server without Athion, no connection) changes nothing", async () => {
    vi.mocked(api.passwordVaultStatus).mockRejectedValueOnce(new ApiError(503, { error: "Athion isn't set up" })).mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await useCryptoStore.getState().initialize();
    await useCryptoStore.getState().initialize();
    expect(api.passwordVaultStatus).toHaveBeenCalledTimes(2);
    expect(useCryptoStore.getState()).toMatchObject({ resetByEmail: false, resetAsk: false });
  });

  it("a move that fails goes on asking; the dialog opens once for the reset, the notices stay until it moves", async () => {
    vi.mocked(api.passwordVaultStatus).mockResolvedValue({ epoch: 1, vault: true });
    await useCryptoStore.getState().initialize();
    useCryptoStore.getState().closeResetAsk();
    vi.mocked(api.passwordConfirm).mockResolvedValue({ vault: { dmVault: await vaultFor(V, PASSWORD), epoch: 1 } });
    anchor.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    expect(await useCryptoStore.getState().enterPassword(PASSWORD)).toBe("Can't reach the server. Check your connection and try again.");
    expect(useCryptoStore.getState()).toMatchObject({ resetByEmail: true, resetAsk: false });
    // A reconnect checks again: still asking, without opening the dialog again for the same reset.
    await useCryptoStore.getState().initialize();
    expect(useCryptoStore.getState()).toMatchObject({ resetByEmail: true, resetAsk: false });
    expect(await useCryptoStore.getState().enterPassword(PASSWORD)).toBeNull();
    expect(anchor).toHaveBeenLastCalledWith(V);
    expect(useCryptoStore.getState().resetByEmail).toBe(false);
  });

  it("a running app checks every ten minutes", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await useCryptoStore.getState().initialize();
      expect(useCryptoStore.getState().resetByEmail).toBe(false);
      vi.mocked(api.passwordVaultStatus).mockResolvedValue({ epoch: 1, vault: false });
      vi.advanceTimersByTime(10 * 60_000 - 1);
      await flush();
      expect(api.passwordVaultStatus).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1);
      await flush();
      expect(api.passwordVaultStatus).toHaveBeenCalledTimes(2);
      expect(useCryptoStore.getState()).toMatchObject({ resetByEmail: true, resetAsk: true });
      // Signed out: no more checks.
      useCryptoStore.getState().reset();
      vi.advanceTimersByTime(30 * 60_000);
      await flush();
      expect(api.passwordVaultStatus).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("removing a computer with the new password moves the keys as entering it does: no more asking", async () => {
    vi.spyOn(DMKeyAccount.prototype, "removeDevice").mockResolvedValue(NEXT_V);
    vi.spyOn(DMKeyAccount.prototype, "preparedVaultKey", "get").mockReturnValue(NEXT_V);
    vi.mocked(api.passwordVaultReplace).mockResolvedValue({ epoch: 1 });
    vi.mocked(api.passwordVaultStatus).mockResolvedValue({ epoch: 1, vault: true });
    await useCryptoStore.getState().initialize();
    expect(useCryptoStore.getState().resetByEmail).toBe(true);
    vi.mocked(api.passwordConfirm).mockResolvedValue({ vault: { dmVault: await vaultFor(V, PASSWORD), epoch: 1 }, grant: "grant-remove" });
    useCryptoStore.getState().openChange({ kind: "remove", deviceId: "d-old", deviceName: "Old laptop" });
    await useCryptoStore.getState().confirmChange(PASSWORD);
    expect(DMKeyAccount.prototype.removeDevice).toHaveBeenCalledWith("d-old", "grant-remove");
    expect(useCryptoStore.getState().resetByEmail).toBe(false);
  });
});
