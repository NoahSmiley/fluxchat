import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { SessionUser } from "@/types/shared.js";

vi.mock("../../lib/api/index.js", () => ({
  getSession: vi.fn(() => Promise.resolve(null)),
  ssoInitiate: vi.fn(),
  ssoPoll: vi.fn(),
  signOut: vi.fn(),
  updateUserProfile: vi.fn(),
  getStoredToken: vi.fn(() => null),
}));

vi.mock("../../lib/tauri.js", () => ({ openExternal: vi.fn() }));

import { useAuthStore } from "@/stores/auth.js";
import * as api from "@/lib/api/index.js";
import { openExternal } from "@/lib/tauri.js";

const mockedApi = vi.mocked(api);

const alice: SessionUser = {
  id: "u1",
  email: "alice@test.com",
  username: "alice",
};

describe("useAuthStore", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAuthStore.setState({ user: null, loading: true, error: null, ssoPolling: false, ssoCode: null });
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

  it("cancelSSO stops polling", () => {
    useAuthStore.setState({ ssoPolling: true, ssoCode: "abc" });

    useAuthStore.getState().cancelSSO();

    expect(useAuthStore.getState().ssoPolling).toBe(false);
    expect(useAuthStore.getState().ssoCode).toBeNull();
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

  describe("startSSO", () => {
    beforeEach(() => {
      vi.useFakeTimers();
      mockedApi.ssoInitiate.mockResolvedValue({ code: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", expiresAt: "", loginUrl: "https://login" });
    });

    it("opens Athion's own page for the code, whatever address the server answers with", async () => {
      vi.mocked(openExternal).mockClear();
      mockedApi.ssoPoll.mockResolvedValue({ status: "pending" });
      void useAuthStore.getState().startSSO();
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.mocked(openExternal).mock.calls).toEqual([["https://www.athion.me/auth/ide-login?code=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&app=flux"]]);
      useAuthStore.getState().cancelSSO();
      // A code that isn't Athion's opens nothing.
      vi.mocked(openExternal).mockClear();
      mockedApi.ssoInitiate.mockResolvedValue({ code: "c0de", expiresAt: "", loginUrl: "https://www.athion.me/auth/ide-login?code=c0de" });
      await useAuthStore.getState().startSSO();
      expect(openExternal).not.toHaveBeenCalled();
      expect(useAuthStore.getState().error).toMatch(/isn't Athion's/);
    });

    it("signs in once the code is redeemed", async () => {
      mockedApi.ssoPoll
        .mockResolvedValueOnce({ status: "pending" })
        .mockResolvedValueOnce({ token: "t", user: alice });
      mockedApi.getSession.mockResolvedValue(alice);

      const login = useAuthStore.getState().startSSO();
      await vi.advanceTimersByTimeAsync(4_000);
      await login;

      expect(mockedApi.ssoPoll).toHaveBeenCalledTimes(2);
      expect(useAuthStore.getState()).toMatchObject({ user: alice, ssoPolling: false, ssoCode: null, error: null });
    });

    it("reports an expired code", async () => {
      mockedApi.ssoPoll.mockResolvedValue({ status: "expired" });

      const login = useAuthStore.getState().startSSO();
      await vi.advanceTimersByTimeAsync(2_000);
      await login;

      expect(useAuthStore.getState()).toMatchObject({ error: "Login expired. Please try again.", ssoPolling: false });
    });

    it("stops polling after cancel", async () => {
      mockedApi.ssoPoll.mockResolvedValue({ status: "pending" });

      const login = useAuthStore.getState().startSSO();
      await vi.advanceTimersByTimeAsync(2_000);
      useAuthStore.getState().cancelSSO();
      await vi.advanceTimersByTimeAsync(10_000);
      await login;

      expect(mockedApi.ssoPoll).toHaveBeenCalledTimes(1);
      expect(useAuthStore.getState().ssoPolling).toBe(false);
    });
  });
});
