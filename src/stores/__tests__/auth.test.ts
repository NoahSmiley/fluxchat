import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { SessionUser } from "@/types/shared.js";

vi.mock("../../lib/api/index.js", () => ({
  getSession: vi.fn(() => Promise.resolve(null)),
  passwordPrelogin: vi.fn(),
  passwordLogin: vi.fn(),
  joinWithCode: vi.fn(),
  resetWithCode: vi.fn(),
  signOut: vi.fn(),
  updateUserProfile: vi.fn(),
  getStoredToken: vi.fn(() => null),
}));

vi.mock("@/lib/password/derive.js", async (original) => {
  const { fakeKeys } = await import("./password-fakes.js");
  return { ...(await original<typeof import("@/lib/password/derive.js")>()), derivePasswordKeys: vi.fn(fakeKeys) };
});

import { SESSION_ENDED_TEXT, takeSignInKeys, useAuthStore } from "@/stores/auth.js";
import * as api from "@/lib/api/index.js";
import { ApiError } from "@/lib/api/base.js";
import { fakeKeys, KDF, SALT } from "./password-fakes.js";

const mockedApi = vi.mocked(api);

const alice: SessionUser = {
  id: "u1",
  email: "alice@test.com",
  username: "alice",
};

describe("signing in with the password", () => {
  const PASSWORD = "correct horse battery staple";
  const vault = { dmVault: null, epoch: 0 };

  beforeEach(() => {
    vi.clearAllMocks();
    useAuthStore.setState({ user: null, loading: false, error: null, signingIn: false });
    mockedApi.passwordPrelogin.mockResolvedValue({ salt: SALT, kdf: KDF });
  });

  it("asks for the salt by the login typed, sends only the authKey, and holds the keys for the DM keys once", async () => {
    mockedApi.passwordLogin.mockResolvedValue({ user: alice, token: "t", vault });
    mockedApi.getSession.mockResolvedValue(alice);

    expect(await useAuthStore.getState().passwordSignIn("  Alice  ", PASSWORD)).toBe(true);

    expect(mockedApi.passwordPrelogin).toHaveBeenCalledWith("Alice");
    const keys = await fakeKeys(PASSWORD, SALT);
    expect(mockedApi.passwordLogin).toHaveBeenCalledWith({ login: "Alice", authKey: keys.authKey });
    expect(useAuthStore.getState()).toMatchObject({ user: alice, signingIn: false, error: null });
    // Another account's ring gets nothing, and they are dropped all the same.
    expect(takeSignInKeys("someone-else")).toBeNull();
    expect(takeSignInKeys("u1")).toBeNull();
    // Taken once by the account that signed in.
    await useAuthStore.getState().passwordSignIn("alice", PASSWORD);
    expect(takeSignInKeys("u1")).toEqual({ keys, vault });
    expect(takeSignInKeys("u1")).toBeNull();
  });

  it("a wrong login or password says so plainly", async () => {
    mockedApi.passwordLogin.mockRejectedValue(new ApiError(401, { error: "Invalid", reason: "invalid" }));

    expect(await useAuthStore.getState().passwordSignIn("alice", "not it at all")).toBe(false);

    expect(useAuthStore.getState()).toMatchObject({ user: null, signingIn: false, error: "Wrong username or password." });
    expect(takeSignInKeys("u1")).toBeNull();
  });

  it.each(["invite", "reset"] as const)("using a code (%s) signs in, and holds the new password's keys for the DM keys", async (kind) => {
    const call = kind === "invite" ? mockedApi.joinWithCode : mockedApi.resetWithCode;
    call.mockResolvedValue({ user: alice, token: "t", vault: { dmVault: null, epoch: 2 } });
    mockedApi.getSession.mockResolvedValue(alice);
    const purpose = kind === "invite" ? { kind } : { kind, username: "alice" };

    expect(await useAuthStore.getState().redeemCode("482913057612", purpose, "alice", PASSWORD)).toBe(true);

    const sent = call.mock.calls[0][0];
    const keys = await fakeKeys(PASSWORD, sent.salt);
    expect(sent).toMatchObject({ code: "482913057612", kdf: KDF, authKey: keys.authKey });
    expect(useAuthStore.getState()).toMatchObject({ user: alice, signingIn: false, error: null });
    expect(takeSignInKeys("u1")).toEqual({ keys, vault: { dmVault: null, epoch: 2 } });
  });

  it("a code that worked signs in even when the account can't be asked for after", async () => {
    mockedApi.joinWithCode.mockResolvedValue({ user: alice, token: "t", vault: { dmVault: null, epoch: 0 } });
    mockedApi.getSession.mockRejectedValue(new TypeError("Load failed"));
    expect(await useAuthStore.getState().redeemCode("482913057612", { kind: "invite" }, "alice", PASSWORD)).toBe(true);
    expect(useAuthStore.getState()).toMatchObject({ user: alice, signingIn: false, error: null });
  });

  it("signing out drops keys still held", async () => {
    mockedApi.passwordLogin.mockResolvedValue({ user: alice, token: "t", vault });
    mockedApi.getSession.mockResolvedValue(alice);
    await useAuthStore.getState().passwordSignIn("alice", PASSWORD);
    await useAuthStore.getState().logout();
    expect(takeSignInKeys("u1")).toBeNull();
  });
});

describe("useAuthStore", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAuthStore.setState({ user: null, loading: true, error: null, signingIn: false });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("initialize sets user from session", async () => {
    mockedApi.getSession.mockResolvedValue(alice);

    await useAuthStore.getState().initialize();

    expect(useAuthStore.getState().user).toEqual(alice);
    expect(useAuthStore.getState().loading).toBe(false);
  });

  it("initialize sets null when no session", async () => {
    mockedApi.getSession.mockResolvedValue(null);

    await useAuthStore.getState().initialize();

    expect(useAuthStore.getState().user).toBeNull();
    expect(useAuthStore.getState().loading).toBe(false);
    expect(useAuthStore.getState().error).toBeNull();
  });

  it("a session this computer kept that the server ended (a password changed): signed out, and the sign-in page says why", async () => {
    localStorage.setItem("flux-session-token", "kept");
    mockedApi.getSession.mockResolvedValue(null);

    await useAuthStore.getState().initialize();

    expect(useAuthStore.getState()).toMatchObject({ user: null, loading: false, error: SESSION_ENDED_TEXT });
    expect(localStorage.getItem("flux-session-token")).toBeNull();
  });

  it("gives up on a session check that never answers after 10 seconds, saying why", async () => {
    vi.useFakeTimers();
    mockedApi.getSession.mockReturnValue(new Promise(() => {}));

    const check = useAuthStore.getState().initialize();
    await vi.advanceTimersByTimeAsync(9_900);
    expect(useAuthStore.getState().loading).toBe(true);
    await vi.advanceTimersByTimeAsync(100);
    await check;

    expect(useAuthStore.getState()).toMatchObject({ user: null, loading: false, error: "Can't reach the server" });
  });

  it("drops a session that answers after the check gave up", async () => {
    vi.useFakeTimers();
    let answer: (user: SessionUser) => void = () => {};
    mockedApi.getSession.mockReturnValue(new Promise((resolve) => { answer = resolve; }));

    const check = useAuthStore.getState().initialize();
    await vi.advanceTimersByTimeAsync(10_000);
    await check;
    answer(alice);
    await vi.advanceTimersByTimeAsync(0);

    expect(useAuthStore.getState().user).toBeNull();
  });

  it("says the server can't be reached when the session check fails", async () => {
    mockedApi.getSession.mockRejectedValue(new TypeError("Load failed"));

    await useAuthStore.getState().initialize();

    expect(useAuthStore.getState()).toMatchObject({ user: null, loading: false, error: "Can't reach the server" });
  });

  it("logout clears user", async () => {
    useAuthStore.setState({ user: alice });
    mockedApi.signOut.mockResolvedValue(undefined);

    await useAuthStore.getState().logout();

    expect(useAuthStore.getState().user).toBeNull();
  });

  it("logout clears user even when the sign-out request fails", async () => {
    useAuthStore.setState({ user: alice });
    mockedApi.signOut.mockRejectedValue(new Error("offline"));

    await useAuthStore.getState().logout();

    expect(useAuthStore.getState().user).toBeNull();
  });
});
