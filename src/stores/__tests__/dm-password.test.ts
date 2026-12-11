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
import { derivePasswordKeys, WeakKdf } from "@/lib/password/derive.js";
import { passwordKeys, pinKdf } from "@/stores/password.js";
import { sha256Hex } from "@/lib/setup-code.js";
import { SESSION_ENDED_TEXT, useAuthStore } from "@/stores/auth.js";
import { useCryptoStore } from "@/stores/crypto.js";
import { fakeKeys, KDF, openFor, SALT, vaultFor } from "./password-fakes.js";

vi.mock("@/lib/password/derive.js", async (original) => {
  const { fakeKeys: fake, fakeUpgradeKeys } = await import("./password-fakes.js");
  return { ...(await original<typeof import("@/lib/password/derive.js")>()), derivePasswordKeys: vi.fn(fake), deriveUpgradeKeys: vi.fn(fakeUpgradeKeys) };
});
vi.mock("@/lib/api/index.js", async (original) => ({
  ...(await original<typeof import("@/lib/api/index.js")>()),
  getSession: vi.fn(async () => null),
  passwordPrelogin: vi.fn(),
  passwordLogin: vi.fn(),
  passwordUpgrade: vi.fn(),
  passwordConfirmUpgrade: vi.fn(),
  passwordConfirm: vi.fn(),
  passwordVault: vi.fn(),
  passwordVaultReplace: vi.fn(),
  passwordChange: vi.fn(),
  passwordFirst: vi.fn(),
  passwordVaultStatus: vi.fn(),
  setupCodePasswordUsable: vi.fn(),
  claimSetupCode: vi.fn(),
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
let sealedWith: MockInstance<DMKeyAccount["sealedWith"]>;
let rotateKey: MockInstance<DMKeyAccount["rotateKey"]>;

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
  useAuthStore.setState({ user: null, error: null, signingIn: false });
  useCryptoStore.getState().reset();
  useCryptoStore.setState(initial, true);
  for (const fn of [
    api.passwordPrelogin, api.passwordLogin, api.passwordConfirm, api.passwordVault, api.passwordVaultReplace, api.passwordChange, api.passwordFirst,
    api.passwordVaultStatus, api.setupCodePasswordUsable, api.claimSetupCode, api.passwordUpgrade, api.passwordConfirmUpgrade,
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
  // Unless a test says otherwise, the vault's V seals the account's latest version.
  sealedWith = vi.spyOn(DMKeyAccount.prototype, "sealedWith").mockResolvedValue(true);
  rotateKey = vi.spyOn(DMKeyAccount.prototype, "rotateKey").mockResolvedValue(NEXT_V);
  vi.spyOn(DMKeyAccount.prototype, "preparedVaultKey", "get").mockReturnValue(NEXT_V);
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

  it("locked, a line it can't vouch for (stale): joins it by a rotation confirmed with the password; then the new vault key is the vault", async () => {
    mode = "locked";
    unlock.mockResolvedValue({ ok: false, reason: "stale" });
    const rejoin = vi.spyOn(DMKeyAccount.prototype, "rejoin").mockResolvedValue(NEXT_V);
    const vault = await vaultFor(V, PASSWORD);
    vi.mocked(api.passwordConfirm).mockResolvedValue({ vault: { dmVault: vault, epoch: 0 }, grant: "grant-rotate" });
    vi.mocked(api.passwordVaultReplace).mockResolvedValue({ epoch: 0 });
    await signInAndStart({ dmVault: vault, epoch: 0 });
    expect(confirmations()).toEqual([{ authKey: await authKey(), binding: { action: "rotate", keyId: NEW_KEY } }]);
    expect(rejoin).toHaveBeenCalledWith(V, "grant-rotate");
    const replaced = vi.mocked(api.passwordVaultReplace).mock.calls[0][0];
    expect(replaced.current).toBe(vault);
    expect(await openFor(replaced.dmVault, PASSWORD, SALT)).toBe(NEXT_V);
    expect(useCryptoStore.getState().stuck).toBe(false);
  });

  it("locked, stale, but the rejoin joined without the rotation (its retry found its own line again): the vault stays as it is", async () => {
    mode = "locked";
    unlock.mockResolvedValue({ ok: false, reason: "stale" });
    const rejoin = vi.spyOn(DMKeyAccount.prototype, "rejoin").mockResolvedValue(null);
    const vault = await vaultFor(V, PASSWORD);
    vi.mocked(api.passwordConfirm).mockResolvedValue({ vault: { dmVault: vault, epoch: 0 }, grant: "grant-rotate" });
    await signInAndStart({ dmVault: vault, epoch: 0 });
    expect(rejoin).toHaveBeenCalledWith(V, "grant-rotate");
    expect(api.passwordVaultReplace).not.toHaveBeenCalled();
    expect(api.passwordVault).not.toHaveBeenCalled();
    expect(useCryptoStore.getState().stuck).toBe(false);
  });

  it("ready, the vault's V seals the latest version: only a newer version it didn't take in is taken in (anchor with V)", async () => {
    mode = "ready";
    await signInAndStart({ dmVault: await vaultFor(V, PASSWORD), epoch: 0 });
    expect(sealedWith).toHaveBeenCalledWith(V);
    expect(anchor).toHaveBeenCalledWith(V);
    expect(rotateKey).not.toHaveBeenCalled();
    expect(unlock).not.toHaveBeenCalled();
    expect(api.passwordVault).not.toHaveBeenCalled();
  });

  it("ready, still on a 0.7 recovery key with no vault: a new V, its vault, then its keys move to it; the account key stays", async () => {
    mode = "ready";
    vi.spyOn(DMKeyAccount.prototype, "onRecoveryKey", "get").mockReturnValue(true);
    vi.mocked(api.passwordVault).mockResolvedValue({ epoch: 0 });
    await signInAndStart({ dmVault: null, epoch: 0 });
    const made = vi.mocked(api.passwordVault).mock.calls[0][0];
    expect(anchor).toHaveBeenCalledWith(await openFor(made.dmVault, PASSWORD, SALT));
    expect(rotateKey).not.toHaveBeenCalled();
  });

  it("ready, no vault (a password changed or reset dropped it): a new account key and vault key, confirmed with the password; then the new vault key is the vault", async () => {
    mode = "ready";
    vi.mocked(api.passwordConfirm).mockResolvedValue({ vault: { dmVault: null, epoch: 3 }, grant: "grant-rotate" });
    vi.mocked(api.passwordVault).mockResolvedValue({ epoch: 3 });
    await signInAndStart({ dmVault: null, epoch: 3 });
    expect(confirmations()).toEqual([{ authKey: await authKey(), binding: { action: "rotate", keyId: NEW_KEY } }]);
    expect(rotateKey).toHaveBeenCalledWith("grant-rotate");
    const made = vi.mocked(api.passwordVault).mock.calls[0][0];
    expect(made.epoch).toBe(3);
    expect(await openFor(made.dmVault, PASSWORD, SALT)).toBe(NEXT_V);
    expect(rotateKey.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(api.passwordVault).mock.invocationCallOrder[0]);
    expect(anchor).not.toHaveBeenCalled();
  });

  it("ready, a vault whose V doesn't seal the latest (an old one served again, a change cut short): never sealed with; a rotation replaces it", async () => {
    mode = "ready";
    sealedWith.mockResolvedValue(false);
    const old = await vaultFor(V, PASSWORD);
    vi.mocked(api.passwordConfirm).mockResolvedValue({ vault: { dmVault: old, epoch: 0 }, grant: "grant-rotate" });
    vi.mocked(api.passwordVaultReplace).mockResolvedValue({ epoch: 0 });
    await signInAndStart({ dmVault: old, epoch: 0 });
    expect(anchor).not.toHaveBeenCalled();
    expect(rotateKey).toHaveBeenCalledWith("grant-rotate");
    const replaced = vi.mocked(api.passwordVaultReplace).mock.calls[0][0];
    expect(replaced.current).toBe(old);
    expect(await openFor(replaced.dmVault, PASSWORD, SALT)).toBe(NEXT_V);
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

describe("an account from before Athion's new scheme (a bcrypt hash there) moves over with the password it has", () => {
  const upgrade = () => new ApiError(409, { error: "This account moves to Athion's new sign-in with its password", reason: "upgrade" });
  /** What the app sent to move it over, and the keys the same password has with that salt. */
  const movedWith = async (calls: { mock: { calls: unknown[][] } }) => {
    const sent = calls.mock.calls[0][0] as api.UpgradeCredentials;
    return { sent, keys: await fakeKeys(PASSWORD, sent.salt) };
  };

  it("signing in: moved over on the way, with no extra screen; the DM keys set up with the keys it has from then on", async () => {
    vi.mocked(api.passwordLogin).mockRejectedValue(upgrade());
    vi.mocked(api.passwordUpgrade).mockResolvedValue({ user: noah, token: "session", vault: { dmVault: null, epoch: 1 } });
    vi.mocked(api.passwordConfirm).mockResolvedValue({ vault: { dmVault: null, epoch: 1 }, grant: "grant-setup" });
    vi.mocked(api.passwordVault).mockResolvedValue({ epoch: 1 });
    expect(await useAuthStore.getState().passwordSignIn("noah", PASSWORD)).toBe(true);
    expect(useAuthStore.getState()).toMatchObject({ user: noah, error: null, signingIn: false });

    const { sent, keys } = await movedWith(vi.mocked(api.passwordUpgrade));
    expect(sent.salt).not.toBe(SALT);
    expect(sent).toEqual({ login: "noah", password: PASSWORD, salt: sent.salt, kdf: KDF, authKey: keys.authKey, webKeyHash: sent.webKeyHash });
    expect(sent.webKeyHash).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // The password went to that one request only.
    expect(JSON.stringify(vi.mocked(api.passwordLogin).mock.calls)).not.toContain(PASSWORD);

    await useCryptoStore.getState().initialize();
    expect(confirmations()).toEqual([{ authKey: keys.authKey, binding: { action: "setup", keyId: NEW_KEY } }]);
    const made = vi.mocked(api.passwordVault).mock.calls[0][0];
    expect(made.authKey).toBe(keys.authKey);
    expect(setUp).toHaveBeenCalledWith(await openFor(made.dmVault, PASSWORD, sent.salt), "grant-setup");
    expect(api.passwordConfirmUpgrade).not.toHaveBeenCalled();
  });

  it("signing in with a wrong password says so plainly, as for any account", async () => {
    vi.mocked(api.passwordLogin).mockRejectedValue(upgrade());
    vi.mocked(api.passwordUpgrade).mockRejectedValue(new ApiError(401, { error: "Wrong email, username or password", reason: "invalid" }));
    expect(await useAuthStore.getState().passwordSignIn("noah", "not it at all")).toBe(false);
    expect(useAuthStore.getState()).toMatchObject({ user: null, error: "Wrong email, username or password." });
  });

  it("entering it on a computer signed in from before: moved over keeping this session, then the keys finish with it", async () => {
    useAuthStore.setState({ user: noah });
    await useCryptoStore.getState().initialize();
    vi.mocked(api.passwordConfirm)
      .mockRejectedValueOnce(upgrade())
      .mockResolvedValue({ vault: { dmVault: null, epoch: 1 }, grant: "grant-setup" });
    vi.mocked(api.passwordConfirmUpgrade).mockResolvedValue({ vault: { dmVault: null, epoch: 1 } });
    vi.mocked(api.passwordVault).mockResolvedValue({ epoch: 1 });
    expect(await useCryptoStore.getState().enterPassword(PASSWORD)).toBeNull();

    const { sent, keys } = await movedWith(vi.mocked(api.passwordConfirmUpgrade));
    expect(sent).toEqual({ password: PASSWORD, salt: sent.salt, kdf: KDF, authKey: keys.authKey, webKeyHash: sent.webKeyHash });
    expect(confirmations()).toEqual([
      { authKey: await authKey() },
      { authKey: keys.authKey },
      { authKey: keys.authKey, binding: { action: "setup", keyId: NEW_KEY } },
    ]);
    expect(setUp).toHaveBeenCalled();
  });

  it("entering a wrong one says so, and nothing moves or unlocks", async () => {
    useAuthStore.setState({ user: noah });
    await useCryptoStore.getState().initialize();
    vi.mocked(api.passwordConfirm).mockRejectedValue(upgrade());
    vi.mocked(api.passwordConfirmUpgrade).mockRejectedValue(new ApiError(401, { error: "Wrong password", reason: "invalid" }));
    expect(await useCryptoStore.getState().enterPassword("not it at all")).toBe("That password isn't right.");
    expect(api.passwordConfirm).toHaveBeenCalledTimes(1);
    expect(setUp).not.toHaveBeenCalled();
  });

  it("a Flux server that can't move it over yet says to try again, and never to go to athion.me", async () => {
    vi.mocked(api.passwordLogin).mockRejectedValue(upgrade());
    vi.mocked(api.passwordUpgrade).mockRejectedValue(new ApiError(404, { error: "not found" }));
    expect(await useAuthStore.getState().passwordSignIn("noah", PASSWORD)).toBe(false);
    const said = useAuthStore.getState().error ?? "";
    expect(said).toBe("Flux couldn't finish signing in this account just now. Try again in a little while.");
    expect(said).not.toContain("athion.me");
  });
});

describe("key changes confirmed with the password", () => {
  let removeDevice: MockInstance<DMKeyAccount["removeDevice"]>;
  let startOver: MockInstance<DMKeyAccount["startOver"]>;

  beforeEach(async () => {
    useAuthStore.setState({ user: noah });
    removeDevice = vi.spyOn(DMKeyAccount.prototype, "removeDevice").mockResolvedValue(NEXT_V);
    startOver = vi.spyOn(DMKeyAccount.prototype, "startOver").mockResolvedValue(NEXT_V);
    vi.mocked(api.passwordVaultReplace).mockResolvedValue({ epoch: 0 });
  });

  it("removing a computer: the binding names it and the new key; the change, then the new vault key replaces V in the vault", async () => {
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
    expect(removeDevice.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(api.passwordVaultReplace).mock.invocationCallOrder[0]);
    expect(removeDevice).toHaveBeenCalledWith("d-old", "grant-remove");
    expect(anchor).not.toHaveBeenCalled();
    expect(useCryptoStore.getState().change).toBeNull();
  });

  it("a change that fails leaves the vault as it was: nothing to undo", async () => {
    mode = "ready";
    await useCryptoStore.getState().initialize();
    vi.mocked(api.passwordConfirm).mockResolvedValue({ vault: { dmVault: await vaultFor(V, PASSWORD), epoch: 0 }, grant: "grant-remove" });
    removeDevice.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    useCryptoStore.getState().openChange({ kind: "remove", deviceId: "d-old", deviceName: "Old laptop" });
    await useCryptoStore.getState().confirmChange(PASSWORD);
    expect(api.passwordVaultReplace).not.toHaveBeenCalled();
    expect(anchor).not.toHaveBeenCalled();
    expect(useCryptoStore.getState().change).toMatchObject({ busy: false, error: "Can't reach the server. Check your connection and try again." });
  });

  it("a change that landed but whose vault couldn't be put stands: the next password on a computer with the keys finishes it", async () => {
    mode = "ready";
    await useCryptoStore.getState().initialize();
    vi.mocked(api.passwordConfirm).mockResolvedValue({ vault: { dmVault: await vaultFor(V, PASSWORD), epoch: 0 }, grant: "grant-remove" });
    vi.mocked(api.passwordVaultReplace).mockRejectedValue(new TypeError("Failed to fetch"));
    useCryptoStore.getState().openChange({ kind: "remove", deviceId: "d-old", deviceName: "Old laptop" });
    await useCryptoStore.getState().confirmChange(PASSWORD);
    expect(removeDevice).toHaveBeenCalledWith("d-old", "grant-remove");
    expect(useCryptoStore.getState().change).toBeNull();
  });

  it("a vault another computer replaced meanwhile: replaced again only while this change is the newest", async () => {
    mode = "ready";
    await useCryptoStore.getState().initialize();
    const read = await vaultFor(V, PASSWORD);
    const theirs = await vaultFor(`${"t".repeat(42)}t`, PASSWORD);
    vi.mocked(api.passwordConfirm)
      .mockResolvedValueOnce({ vault: { dmVault: read, epoch: 0 }, grant: "grant-remove" })
      .mockResolvedValueOnce({ vault: { dmVault: theirs, epoch: 0 } });
    vi.mocked(api.passwordVaultReplace).mockRejectedValueOnce(new ApiError(409, { error: "The vault changed", reason: "changed", epoch: 0 })).mockResolvedValueOnce({ epoch: 0 });
    useCryptoStore.getState().openChange({ kind: "remove", deviceId: "d-old", deviceName: "Old laptop" });
    await useCryptoStore.getState().confirmChange(PASSWORD);
    expect(vi.mocked(api.passwordVaultReplace).mock.calls.map(([body]) => body.current)).toEqual([read, theirs]);

    // And left as it is when the other computer's change is the newest.
    vi.mocked(api.passwordVaultReplace).mockReset().mockRejectedValue(new ApiError(409, { error: "The vault changed", reason: "changed", epoch: 0 }));
    vi.mocked(api.passwordConfirm).mockResolvedValue({ vault: { dmVault: read, epoch: 0 }, grant: "grant-remove" });
    sealedWith.mockResolvedValue(false);
    useCryptoStore.getState().openChange({ kind: "remove", deviceId: "d-other", deviceName: "Other laptop" });
    await useCryptoStore.getState().confirmChange(PASSWORD);
    expect(api.passwordVaultReplace).toHaveBeenCalledTimes(1);
    expect(useCryptoStore.getState().change).toBeNull();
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
    const dmVault = await vaultFor(V, PASSWORD);
    vi.mocked(api.passwordConfirm)
      .mockResolvedValueOnce({ vault: { dmVault, epoch: 0 }, grant: "grant-1" })
      .mockResolvedValueOnce({ vault: { dmVault, epoch: 0 }, grant: "grant-2" });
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

describe("a first password with a new setup code, for someone who joined in 0.7 and holds no token", () => {
  const riley = { id: "u-riley", email: "riley@example.com", username: "RayRayD" };
  const kept = () => JSON.parse(localStorage.getItem("flux-setup-code") ?? "null") as { userId: string; passwordToken: string } | null;

  beforeEach(() => {
    useAuthStore.setState({ user: riley });
    vi.mocked(api.passwordVaultStatus).mockResolvedValue({ epoch: 0, vault: false, noPassword: true });
  });

  it("asks for a code when Athion says the account has no password and this computer holds no token, and only then", async () => {
    await useCryptoStore.getState().initialize();
    expect(useCryptoStore.getState()).toMatchObject({ needsCode: true, needsPassword: false, choosing: false });

    // An account with a password (the answer has no noPassword): no code.
    useCryptoStore.getState().reset();
    vi.mocked(api.passwordVaultStatus).mockResolvedValue({ epoch: 0, vault: false });
    await useCryptoStore.getState().initialize();
    expect(useCryptoStore.getState().needsCode).toBe(false);

    // A token from signing in with a code: choosing the password takes over.
    useCryptoStore.getState().reset();
    vi.mocked(api.passwordVaultStatus).mockResolvedValue({ epoch: 0, vault: false, noPassword: true });
    localStorage.setItem("flux-setup-code", JSON.stringify({ userId: "u-riley", passwordToken: "b".repeat(64) }));
    vi.mocked(api.setupCodePasswordUsable).mockResolvedValue({ usable: true });
    await useCryptoStore.getState().initialize();
    expect(useCryptoStore.getState()).toMatchObject({ needsCode: false, needsPassword: true });
    expect(api.claimSetupCode).not.toHaveBeenCalled();
  });

  it("a code for this account keeps a new token, sending only its commitment; then the password is chosen with its credential and sets up the DM keys", async () => {
    mode = "unset";
    await useCryptoStore.getState().initialize();
    vi.mocked(api.claimSetupCode).mockResolvedValue({ passwordToken: true });
    expect(await useCryptoStore.getState().enterCode("482913057612")).toBeNull();
    const token = kept()!.passwordToken;
    expect(kept()!.userId).toBe("u-riley");
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(api.claimSetupCode).toHaveBeenCalledWith({ code: "482913057612", passwordToken: await sha256Hex(await sha256Hex(token)) });
    expect(useCryptoStore.getState()).toMatchObject({ needsCode: false, needsPassword: true, choosing: true });

    vi.mocked(api.passwordFirst).mockResolvedValue({});
    vi.mocked(api.passwordVault).mockResolvedValue({ epoch: 0 });
    vi.mocked(api.passwordConfirm).mockResolvedValue({ vault: { dmVault: null, epoch: 0 }, grant: "grant-setup" });
    expect(await useCryptoStore.getState().choosePassword(PASSWORD)).toBeNull();
    const first = vi.mocked(api.passwordFirst).mock.calls[0][0];
    expect(first.passwordToken).toBe(await sha256Hex(token));
    expect(confirmations()).toContainEqual({ authKey: first.authKey, binding: { action: "setup", keyId: NEW_KEY } });
    expect(setUp).toHaveBeenCalled();
    expect(useCryptoStore.getState()).toMatchObject({ needsCode: false, needsPassword: false, choosing: false });
    expect(localStorage.getItem("flux-setup-code")).toBeNull();
  });

  it("a code Athion turns down (another account's, a used one) says why, keeps nothing, and asks again", async () => {
    await useCryptoStore.getState().initialize();
    vi.mocked(api.claimSetupCode).mockRejectedValue(new ApiError(404, { error: "That code isn't right. Check it and try again." }));
    expect(await useCryptoStore.getState().enterCode("555566667777")).toBe("That code isn't right. Check it and try again.");
    expect(kept()).toBeNull();
    expect(useCryptoStore.getState()).toMatchObject({ needsCode: true, needsPassword: false, choosing: false });
    vi.mocked(api.claimSetupCode).mockRejectedValue(new TypeError("Failed to fetch"));
    expect(await useCryptoStore.getState().enterCode("555566667777")).toBe("Can't reach the server. Check your connection and try again.");
    expect(api.passwordFirst).not.toHaveBeenCalled();
  });

  it("an account that has a password after all: nothing is kept, and Flux asks for that password", async () => {
    await useCryptoStore.getState().initialize();
    vi.mocked(api.claimSetupCode).mockResolvedValue({ passwordToken: false });
    expect(await useCryptoStore.getState().enterCode("482913057612")).toBe("Your account already has a password. Enter it to unlock your messages.");
    expect(kept()).toBeNull();
    expect(useCryptoStore.getState()).toMatchObject({ needsCode: false, needsPassword: false, choosing: false });
  });

  it("a token Athion no longer takes when choosing (410) asks for a new code", async () => {
    localStorage.setItem("flux-setup-code", JSON.stringify({ userId: "u-riley", passwordToken: "b".repeat(64) }));
    vi.mocked(api.setupCodePasswordUsable).mockResolvedValue({ usable: true });
    await useCryptoStore.getState().initialize();
    expect(useCryptoStore.getState()).toMatchObject({ needsCode: false, needsPassword: true });
    vi.mocked(api.passwordFirst).mockRejectedValue(new ApiError(410, { error: "gone", reason: "invalid" }));
    expect(await useCryptoStore.getState().choosePassword(PASSWORD)).toMatch(/Ask whoever added you for a new code/);
    await vi.waitFor(() => expect(useCryptoStore.getState().needsCode).toBe(true));
    expect(useCryptoStore.getState().needsPassword).toBe(false);
  });
});

describe("a new password", () => {
  beforeEach(() => {
    useAuthStore.setState({ user: noah });
  });

  it("sends Flux's new key only, no vault: Athion drops it; this computer, holding the keys, gives the account a new key and vault key at once", async () => {
    mode = "ready";
    await useCryptoStore.getState().initialize();
    vi.mocked(api.passwordChange).mockResolvedValue({ epoch: 3 });
    vi.mocked(api.passwordConfirm).mockResolvedValue({ vault: { dmVault: null, epoch: 3 }, grant: "grant-rotate" });
    vi.mocked(api.passwordVault).mockResolvedValue({ epoch: 3 });
    const next = "a new and longer pass phrase";
    expect(await useCryptoStore.getState().changePassword(PASSWORD, next)).toBeNull();

    const sent = vi.mocked(api.passwordChange).mock.calls[0][0];
    expect(sent.oldAuthKey).toBe(await authKey());
    expect(sent.kdf).toEqual(KDF);
    expect(sent.salt).not.toBe(SALT);
    expect(sent).toEqual({ oldAuthKey: sent.oldAuthKey, salt: sent.salt, kdf: KDF, authKey: (await fakeKeys(next, sent.salt)).authKey });
    // A rotation confirmed with the new password, then its vault key is the new vault.
    expect(confirmations()).toEqual([{ authKey: (await fakeKeys(next, sent.salt)).authKey, binding: { action: "rotate", keyId: NEW_KEY } }]);
    expect(rotateKey).toHaveBeenCalledWith("grant-rotate");
    const made = vi.mocked(api.passwordVault).mock.calls[0][0];
    expect(made.epoch).toBe(3);
    expect(await openFor(made.dmVault, next, sent.salt)).toBe(NEXT_V);
    expect(anchor).not.toHaveBeenCalled();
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

  it("slept through it: asks for the new password when it starts, which gives the account a new key and vault key; then asks no more", async () => {
    vi.mocked(api.passwordVaultStatus).mockResolvedValue({ epoch: 1, vault: false });
    await useCryptoStore.getState().initialize();
    expect(useCryptoStore.getState()).toMatchObject({ resetByEmail: true, resetAsk: true });
    vi.mocked(api.passwordConfirm).mockResolvedValue({ vault: { dmVault: null, epoch: 1 }, grant: "grant-rotate" });
    vi.mocked(api.passwordVault).mockResolvedValue({ epoch: 1 });
    expect(await useCryptoStore.getState().enterPassword(PASSWORD)).toBeNull();
    expect(rotateKey).toHaveBeenCalledWith("grant-rotate");
    const made = vi.mocked(api.passwordVault).mock.calls[0][0];
    expect(made.epoch).toBe(1);
    expect(await openFor(made.dmVault, PASSWORD, SALT)).toBe(NEXT_V);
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

describe("the Argon2 cost kept per login (review 7 and 8 notes)", () => {
  const LOWER = { alg: "argon2id", m: 65536, t: 3, p: 1 } as const;

  it("a cost lower than the one Athion last took for a login is refused, before anything is derived", async () => {
    pinKdf("noah", KDF);
    vi.mocked(api.passwordPrelogin).mockResolvedValue({ salt: SALT, kdf: LOWER });
    await expect(passwordKeys("noah", PASSWORD)).rejects.toBeInstanceOf(WeakKdf);
    expect(derivePasswordKeys).not.toHaveBeenCalled();
    // Another login on this computer isn't held to it.
    await expect(passwordKeys("someone else", PASSWORD)).resolves.toMatchObject({ kdf: LOWER });
  });

  it("is kept no higher than the cost this app issues: a made-up success can't lock the computer out", async () => {
    pinKdf("noah", { alg: "argon2id", m: 1048576, t: 10, p: 4 });
    vi.mocked(api.passwordPrelogin).mockResolvedValue({ salt: SALT, kdf: KDF });
    await expect(passwordKeys("noah", PASSWORD)).resolves.toMatchObject({ kdf: KDF });
  });

  it("stays when the server says the vault's epoch moved on, and is never lowered: only a higher cost replaces it", async () => {
    useAuthStore.setState({ user: noah });
    mode = "ready";
    pinKdf(noah, KDF);
    // A server that makes up a password change or reset, every check, epoch after epoch.
    for (const epoch of [1, 2, 7]) {
      vi.mocked(api.passwordVaultStatus).mockResolvedValue({ epoch, vault: false });
      await useCryptoStore.getState().initialize();
    }
    vi.mocked(api.passwordPrelogin).mockResolvedValue({ salt: SALT, kdf: LOWER });
    for (const who of [noah, "noah", noah.email, ` ${noah.email.toUpperCase()} `]) await expect(passwordKeys(who, PASSWORD)).rejects.toBeInstanceOf(WeakKdf);
    // The password entered with the lower cost, as a server's made-up success would have it: the pin stays.
    pinKdf(noah, LOWER, "noah");
    await expect(passwordKeys(noah, PASSWORD)).rejects.toBeInstanceOf(WeakKdf);
    await expect(useCryptoStore.getState().enterPassword(PASSWORD)).resolves.toBe(new WeakKdf().message);
    expect(derivePasswordKeys).not.toHaveBeenCalled();
    vi.mocked(api.passwordPrelogin).mockResolvedValue({ salt: SALT, kdf: KDF });
    await expect(passwordKeys(noah, PASSWORD)).resolves.toMatchObject({ kdf: KDF });
  });

  it("is kept for the account, by its user id: its email changed, or signed in by username, the cost still holds", async () => {
    vi.mocked(api.passwordLogin).mockResolvedValue({ user: noah, token: "session", vault: { dmVault: null, epoch: 0 } });
    expect(await useAuthStore.getState().passwordSignIn(noah.email, PASSWORD)).toBe(true);
    vi.mocked(api.passwordPrelogin).mockResolvedValue({ salt: SALT, kdf: LOWER });
    // Signing in again by username, or the email as typed: held to what the account took.
    for (const login of ["noah", " Noah@Example.com "]) await expect(passwordKeys(login, PASSWORD)).rejects.toBeInstanceOf(WeakKdf);
    // Its email changed on Athion: the account's own pin still holds in the app.
    await expect(passwordKeys({ ...noah, email: "noah@elsewhere.example", username: "noah2" }, PASSWORD)).rejects.toBeInstanceOf(WeakKdf);
    // Another account on this computer isn't held to it.
    await expect(passwordKeys({ id: "u-tim", email: "tim@example.com", username: "tim" }, PASSWORD)).resolves.toMatchObject({ kdf: LOWER });
  });
});
