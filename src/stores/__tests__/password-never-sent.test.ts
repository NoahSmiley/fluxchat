// The password never leaves this computer (docs/E2EE.md, "The password"): every flow that takes
// it (signing in, entering it, a key change, a new password, a code) goes through the
// real API client here, and no request carries the password, its unlockKey, the vault key V or
// the new one a key change makes, in the clear. Only fetch is a stand-in, answering as the Flux server would.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { DMKeyAccount, type DMKeyMode } from "@/lib/dm-keys/account.js";
import { toBase64Url } from "@/lib/dm-keys/primitives.js";
import { fakeKeys, KDF, SALT, vaultFor } from "./password-fakes.js";

vi.mock("@/lib/password/derive.js", async (original) => {
  const { fakeKeys: fake } = await import("./password-fakes.js");
  return { ...(await original<typeof import("@/lib/password/derive.js")>()), derivePasswordKeys: vi.fn(fake) };
});

const PASSWORD = "correct horse battery staple";
const NEXT = "a new and longer pass phrase";
const FIRST = "the first one they chose here";
const RESET = "one chosen with a password code";
const V = `${"v".repeat(42)}s`;
/** The vault key a key change makes (prepareKeyChange). */
const NEXT_V = `${"x".repeat(42)}w`;
const noah = { id: "u-noah", email: "noah@example.com", username: "noah" };

const { sent, answers } = vi.hoisted(() => {
  const sent: { url: string; body: string }[] = [];
  /** The server's answers by route; a function gets the request's body. */
  const answers: Record<string, (body: Record<string, unknown>) => unknown> = {};
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = typeof init?.body === "string" ? init.body : "";
    sent.push({ url, body });
    const route = Object.keys(answers).find((path) => url.endsWith(path));
    const answer = route ? answers[route](body ? JSON.parse(body) : {}) : {};
    return new Response(JSON.stringify(answer), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  Object.assign(globalThis, { fetch });
  return { sent, answers };
});

// After fetch is in place: the auth store checks the session as it loads.
const { useAuthStore } = await import("@/stores/auth.js");
const { useCryptoStore } = await import("@/stores/crypto.js");

let mode: DMKeyMode = "unset";
let vault: string | null = null;

beforeEach(async () => {
  Object.assign(globalThis, { indexedDB: new IDBFactory() });
  localStorage.clear();
  vault = await vaultFor(V, PASSWORD);
  Object.assign(answers, {
    "/auth/get-session": () => ({ user: noah }),
    "/auth/password/prelogin": () => ({ salt: SALT, kdf: KDF }),
    "/auth/password/login": () => ({ user: noah, token: "session", vault: { dmVault: null, epoch: 0 } }),
    "/auth/password/confirm": (body: { binding?: unknown }) => ({ vault: { dmVault: vault, epoch: 0 }, ...(body.binding ? { grant: "grant" } : {}) }),
    "/auth/password/vault": () => ({ epoch: 0 }),
    "/auth/password/vault-replace": () => ({ epoch: 0 }),
    "/auth/password/change": () => ({ epoch: 1 }),
    "/auth/code/join": () => ({ user: noah, token: "session", vault: { dmVault: null, epoch: 0 } }),
    "/auth/code/reset": () => ({ user: noah, token: "session", vault: { dmVault: null, epoch: 2 } }),
  });
  vi.spyOn(DMKeyAccount.prototype, "start").mockImplementation(async function (this: DMKeyAccount) {
    this.mode = mode;
  });
  vi.spyOn(DMKeyAccount.prototype, "setUp").mockResolvedValue();
  for (const step of ["removeDevice", "startOver"] as const) vi.spyOn(DMKeyAccount.prototype, step).mockResolvedValue(NEXT_V);
  vi.spyOn(DMKeyAccount.prototype, "preparedVaultKey", "get").mockReturnValue(NEXT_V);
  vi.spyOn(DMKeyAccount.prototype, "rotateKey").mockResolvedValue(NEXT_V);
  vi.spyOn(DMKeyAccount.prototype, "sealedWith").mockResolvedValue(true);
  vi.spyOn(DMKeyAccount.prototype, "unlock").mockResolvedValue({ ok: true });
  vi.spyOn(DMKeyAccount.prototype, "anchor").mockResolvedValue(true);
  vi.spyOn(DMKeyAccount.prototype, "prepareSetup").mockResolvedValue("n".repeat(43));
  vi.spyOn(DMKeyAccount.prototype, "prepareKeyChange").mockResolvedValue("n".repeat(43));
});

afterAll(() => {
  vi.restoreAllMocks();
});

describe("the password stays on this computer", () => {
  it("no request in any flow carries a password, an unlockKey or V", async () => {
    // Signing in, then the DM keys set up with the same keys.
    mode = "unset";
    vault = null;
    expect(await useAuthStore.getState().passwordSignIn("noah", PASSWORD)).toBe(true);
    await useCryptoStore.getState().initialize();
    vault = await vaultFor(V, PASSWORD);

    // Entering it on a locked computer.
    mode = "locked";
    await useCryptoStore.getState().retry();
    expect(await useCryptoStore.getState().enterPassword(PASSWORD)).toBeNull();

    // Removing a computer, and starting over.
    mode = "ready";
    await useCryptoStore.getState().retry();
    useCryptoStore.getState().openChange({ kind: "remove", deviceId: "d-old", deviceName: "Old laptop" });
    await useCryptoStore.getState().confirmChange(PASSWORD);
    useCryptoStore.getState().openChange({ kind: "start-over" });
    await useCryptoStore.getState().confirmChange(PASSWORD);
    expect(useCryptoStore.getState().change).toBeNull();

    // A new password.
    expect(await useCryptoStore.getState().changePassword(PASSWORD, NEXT)).toBeNull();

    // An account made with an invite, and a password chosen with a password code.
    expect(await useAuthStore.getState().redeemCode("482913057612", { kind: "invite" }, "noah", FIRST)).toBe(true);
    expect(await useAuthStore.getState().redeemCode("482913057613", { kind: "reset", username: "noah" }, "noah", RESET)).toBe(true);

    const routes = new Set(sent.map(({ url }) => url.replace(/^.*\/api/, "")));
    for (const route of [
      "/auth/password/prelogin", "/auth/password/login", "/auth/password/confirm", "/auth/password/vault", "/auth/password/vault-replace", "/auth/password/change",
      "/auth/code/join", "/auth/code/reset",
    ]) {
      expect(routes).toContain(route);
    }
    // The new passwords' salts are made here and sent: their unlockKeys follow from them.
    const saltOf = (route: string) => JSON.parse(sent.find(({ url }) => url.endsWith(route))!.body).salt as string;
    const secrets = [PASSWORD, NEXT, FIRST, RESET, V, NEXT_V];
    for (const [password, salt] of [[PASSWORD, SALT], [NEXT, saltOf("/auth/password/change")], [FIRST, saltOf("/auth/code/join")], [RESET, saltOf("/auth/code/reset")]]) {
      secrets.push(toBase64Url((await fakeKeys(password, salt)).unlockKey));
    }
    for (const { url, body } of sent) {
      for (const secret of secrets) {
        expect(body, url).not.toContain(secret);
        expect(url).not.toContain(encodeURIComponent(secret));
      }
    }
    // What does go: authKeys, and vaults sealed with an unlockKey.
    const bodies = sent.map(({ body }) => body).join("\n");
    expect(bodies).toContain((await fakeKeys(PASSWORD, SALT)).authKey);
    expect(bodies).toMatch(/"dmVault":"v1\./);
  });
});
