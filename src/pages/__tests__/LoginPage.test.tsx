import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/lib/api/index.js";
import { ApiError } from "@/lib/api/base.js";
import { useAuthStore } from "@/stores/auth.js";
import { render, setupRender } from "@/test/render.js";
import { LoginPage } from "../LoginPage.js";

vi.mock("@/lib/tauri.js", () => ({ openExternal: vi.fn(async () => {}) }));
vi.mock("@/lib/api/index.js", async (original) => ({
  ...(await original<typeof import("@/lib/api/index.js")>()),
  getSession: vi.fn(async () => null),
  redeemSetupCode: vi.fn(),
  ssoInitiate: vi.fn(),
}));

setupRender();

const riley = { id: "u-riley", email: "riley@example.com", username: "RayRayD" };
const field = () => document.querySelector<HTMLInputElement>('input[aria-label="Your code"]')!;
const button = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === label);
const alertText = () => document.querySelector('[role="alert"]')?.textContent ?? "";

/** Waits, under act, until `check` passes: hashing the secrets and the request take a few turns. */
const until = (check: () => void) => act(() => vi.waitFor(check));

async function type(value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(), value);
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(() => {
  localStorage.clear();
  vi.mocked(api.redeemSetupCode).mockReset();
  vi.mocked(api.getSession).mockReset();
  useAuthStore.setState({ user: null, loading: false, error: null, ssoPolling: false, ssoCode: null, redeeming: false });
});

describe("the sign-in page", () => {
  it("opens on the code, with Sign in with Athion beside it", () => {
    render(<LoginPage />);
    expect(field().placeholder).toBe("Enter your code");
    expect(document.activeElement).toBe(field());
    expect(button("Continue")?.disabled).toBe(true);
    expect(button("Sign in with Athion")).toBeTruthy();
  });

  it("groups the digits as they are typed and signs in on the twelfth, with no browser", async () => {
    vi.mocked(api.redeemSetupCode).mockResolvedValue({ user: riley, token: "session", passwordToken: true });
    vi.mocked(api.getSession).mockResolvedValue(riley);
    render(<LoginPage />);
    await type("48291305");
    expect(field().value).toBe("4829 1305");
    expect(api.redeemSetupCode).not.toHaveBeenCalled();
    await type("4829-1305-7612");
    expect(field().value).toBe("4829 1305 7612");
    await until(() => expect(useAuthStore.getState().user).toEqual(riley));
    expect(api.redeemSetupCode).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.redeemSetupCode).mock.calls[0][0].code).toBe("482913057612");
    const { openExternal } = await import("@/lib/tauri.js");
    expect(openExternal).not.toHaveBeenCalled();
  });

  it("a code turned down says what to do, and a corrected one is sent again", async () => {
    vi.mocked(api.redeemSetupCode)
      .mockRejectedValueOnce(new ApiError(410, { error: "That code has expired. Ask for a new one." }))
      .mockResolvedValueOnce({ user: riley, token: "session", passwordToken: false });
    vi.mocked(api.getSession).mockResolvedValue(riley);
    render(<LoginPage />);
    await type("111122223333");
    await until(() => expect(alertText()).toBe("That code has expired. Ask for a new one."));
    expect(field().getAttribute("aria-invalid")).toBe("true");
    expect(useAuthStore.getState().user).toBeNull();

    await type("11112222333");
    expect(field().getAttribute("aria-invalid")).toBeNull();
    await type("111122223334");
    await until(() => expect(useAuthStore.getState().user).toEqual(riley));
    expect(api.redeemSetupCode).toHaveBeenCalledTimes(2);
  });

  it("Continue sends a code typed in full, as Enter does", async () => {
    vi.mocked(api.redeemSetupCode).mockRejectedValue(new ApiError(404, { error: "That code isn't right. Check it and try again." }));
    render(<LoginPage />);
    await type("482913057612");
    await until(() => expect(alertText()).toBe("That code isn't right. Check it and try again."));
    await act(async () => button("Continue")!.click());
    await until(() => expect(api.redeemSetupCode).toHaveBeenCalledTimes(2));
  });
});
