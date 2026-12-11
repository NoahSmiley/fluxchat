import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/lib/api/index.js";
import { ApiError } from "@/lib/api/base.js";
import { openExternal } from "@/lib/tauri.js";
import { useAuthStore } from "@/stores/auth.js";
import { render, setupRender } from "@/test/render.js";
import { fakeKeys, KDF, SALT } from "@/stores/__tests__/password-fakes.js";
import { LoginPage } from "../LoginPage.js";

vi.mock("@/lib/tauri.js", () => ({ openExternal: vi.fn(async () => {}) }));
vi.mock("@/lib/api/index.js", async (original) => ({
  ...(await original<typeof import("@/lib/api/index.js")>()),
  getSession: vi.fn(async () => null),
  redeemSetupCode: vi.fn(),
  passwordPrelogin: vi.fn(),
  passwordLogin: vi.fn(),
  passwordUpgrade: vi.fn(),
}));
vi.mock("@/lib/password/derive.js", async (original) => {
  const { fakeKeys: fake, fakeUpgradeKeys } = await import("@/stores/__tests__/password-fakes.js");
  return { ...(await original<typeof import("@/lib/password/derive.js")>()), derivePasswordKeys: vi.fn(fake), deriveUpgradeKeys: vi.fn(fakeUpgradeKeys) };
});

setupRender();

const PASSWORD = "correct horse battery staple";
const riley = { id: "u-riley", email: "riley@example.com", username: "RayRayD" };
const input = (label: string) => document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
const field = () => input("Your code");
const button = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === label);
const alertText = () => document.querySelector('[role="alert"]')?.textContent ?? "";

/** Waits, under act, until `check` passes: hashing the secrets and the request take a few turns. */
const until = (check: () => void) => act(() => vi.waitFor(check));

async function typeInto(target: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(target, value);
    target.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const type = (value: string) => typeInto(field(), value);

async function signIn(login: string, password: string) {
  await typeInto(input("Email or username"), login);
  await typeInto(input("Password"), password);
  await act(async () => document.querySelector<HTMLFormElement>(".auth-form")!.requestSubmit());
}

/** The code form, behind "Sign in with a code". */
async function openCodeForm() {
  await act(async () => button("Sign in with a code")!.click());
}

beforeEach(() => {
  localStorage.clear();
  vi.mocked(api.redeemSetupCode).mockReset();
  vi.mocked(api.getSession).mockReset();
  vi.mocked(api.passwordPrelogin).mockReset().mockResolvedValue({ salt: SALT, kdf: KDF });
  vi.mocked(api.passwordLogin).mockReset();
  vi.mocked(api.passwordUpgrade).mockReset();
  vi.mocked(openExternal).mockClear();
  useAuthStore.setState({ user: null, loading: false, error: null, signingIn: false, redeeming: false });
});

describe("the sign-in page", () => {
  it("opens on the email or username and the password, with no browser sign-in", () => {
    render(<LoginPage />);
    expect(document.activeElement).toBe(input("Email or username"));
    expect(input("Password").type).toBe("password");
    expect(button("Sign in")?.disabled).toBe(true);
    expect(button("Sign in with Athion")).toBeUndefined();
    expect(button("Sign in with a code")).toBeTruthy();
  });

  it("signs in with the password's authKey, never the password", async () => {
    vi.mocked(api.passwordLogin).mockResolvedValue({ user: riley, token: "session", vault: { dmVault: null, epoch: 0 } });
    vi.mocked(api.getSession).mockResolvedValue(riley);
    render(<LoginPage />);
    await signIn("RayRayD", PASSWORD);
    await until(() => expect(useAuthStore.getState().user).toEqual(riley));
    expect(api.passwordPrelogin).toHaveBeenCalledWith("RayRayD");
    expect(api.passwordLogin).toHaveBeenCalledWith({ login: "RayRayD", authKey: (await fakeKeys(PASSWORD, SALT)).authKey });
    expect(JSON.stringify(vi.mocked(api.passwordLogin).mock.calls)).not.toContain(PASSWORD);
    expect(openExternal).not.toHaveBeenCalled();
  });

  it("says plainly when the login or password is wrong", async () => {
    vi.mocked(api.passwordLogin).mockRejectedValue(new ApiError(401, { error: "Invalid email or password", reason: "invalid" }));
    render(<LoginPage />);
    await signIn("riley@example.com", "not it at all");
    await until(() => expect(alertText()).toBe("Wrong email, username or password."));
    expect(useAuthStore.getState().user).toBeNull();
  });

  it("an account from before Athion's new scheme signs in with the password it has: no notice, no other page, no extra screen", async () => {
    vi.mocked(api.passwordLogin).mockRejectedValue(new ApiError(409, { error: "Moves over", reason: "upgrade" }));
    vi.mocked(api.passwordUpgrade).mockResolvedValue({ user: riley, token: "session", vault: { dmVault: null, epoch: 1 } });
    vi.mocked(api.getSession).mockResolvedValue(riley);
    render(<LoginPage />);
    await signIn("riley@example.com", PASSWORD);
    await until(() => expect(useAuthStore.getState().user).toEqual(riley));
    expect(api.passwordUpgrade).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.passwordUpgrade).mock.calls[0][0]).toMatchObject({ login: "riley@example.com", password: PASSWORD });
    expect(alertText()).toBe("");
    expect(button("Open athion.me")).toBeUndefined();
    expect(document.body.textContent).not.toContain("upgrade");
    expect(openExternal).not.toHaveBeenCalled();
  });

  it("an account from before with a wrong password is told so, as anyone is, and never sent to athion.me", async () => {
    vi.mocked(api.passwordLogin).mockRejectedValue(new ApiError(409, { error: "Moves over", reason: "upgrade" }));
    vi.mocked(api.passwordUpgrade).mockRejectedValue(new ApiError(401, { error: "Wrong email, username or password", reason: "invalid" }));
    render(<LoginPage />);
    await signIn("riley@example.com", "not it at all");
    await until(() => expect(alertText()).toBe("Wrong email, username or password."));
    expect(document.body.textContent).not.toContain("one-time upgrade");
    expect(document.body.textContent).not.toContain("athion.me");
    expect(button("Open athion.me")).toBeUndefined();
    expect(useAuthStore.getState().user).toBeNull();
  });

  it("says it's checking while the password's keys are worked out", async () => {
    let answer: (value: Awaited<ReturnType<typeof api.passwordLogin>>) => void = () => {};
    vi.mocked(api.passwordLogin).mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    vi.mocked(api.getSession).mockResolvedValue(riley);
    render(<LoginPage />);
    await signIn("riley", PASSWORD);
    await until(() => expect(document.querySelector(".auth-progress")?.textContent).toBe("Checking your password. This takes a moment."));
    expect(input("Password").disabled).toBe(true);
    await act(async () => answer({ user: riley, token: "session", vault: { dmVault: null, epoch: 0 } }));
    await until(() => expect(useAuthStore.getState().user).toEqual(riley));
  });

  it("groups the code's digits as they are typed and signs in on the twelfth, with no browser", async () => {
    vi.mocked(api.redeemSetupCode).mockResolvedValue({ user: riley, token: "session", passwordToken: true });
    vi.mocked(api.getSession).mockResolvedValue(riley);
    render(<LoginPage />);
    await openCodeForm();
    expect(document.activeElement).toBe(field());
    expect(field().placeholder).toBe("Enter your code");
    await type("48291305");
    expect(field().value).toBe("4829 1305");
    expect(api.redeemSetupCode).not.toHaveBeenCalled();
    await type("4829-1305-7612");
    expect(field().value).toBe("4829 1305 7612");
    await until(() => expect(useAuthStore.getState().user).toEqual(riley));
    expect(api.redeemSetupCode).toHaveBeenCalledTimes(1);
    const sent = vi.mocked(api.redeemSetupCode).mock.calls[0][0];
    expect(sent.code).toBe("482913057612");
    // The password token's hash only: no setup pass any more.
    expect(Object.keys(sent).sort()).toEqual(["code", "passwordToken"]);
    expect(openExternal).not.toHaveBeenCalled();
  });

  it("a code turned down says what to do, and a corrected one is sent again", async () => {
    vi.mocked(api.redeemSetupCode)
      .mockRejectedValueOnce(new ApiError(410, { error: "That code has expired. Ask for a new one." }))
      .mockResolvedValueOnce({ user: riley, token: "session", passwordToken: false });
    vi.mocked(api.getSession).mockResolvedValue(riley);
    render(<LoginPage />);
    await openCodeForm();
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

  it("Continue sends a code typed in full, as Enter does; going back to the password clears what the code said", async () => {
    vi.mocked(api.redeemSetupCode).mockRejectedValue(new ApiError(404, { error: "That code isn't right. Check it and try again." }));
    render(<LoginPage />);
    await openCodeForm();
    await type("482913057612");
    await until(() => expect(alertText()).toBe("That code isn't right. Check it and try again."));
    await act(async () => button("Continue")!.click());
    await until(() => expect(api.redeemSetupCode).toHaveBeenCalledTimes(2));
    await act(async () => button("Sign in with your password")!.click());
    expect(alertText()).toBe("");
    expect(input("Email or username")).toBeTruthy();
  });
});
