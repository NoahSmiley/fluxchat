import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/lib/api/index.js";
import { ApiError } from "@/lib/api/base.js";
import { useAuthStore } from "@/stores/auth.js";
import { render, setupRender } from "@/test/render.js";
import { fakeKeys, KDF, SALT } from "@/stores/__tests__/password-fakes.js";
import { LoginPage } from "../LoginPage.js";

vi.mock("@/lib/api/index.js", async (original) => ({
  ...(await original<typeof import("@/lib/api/index.js")>()),
  getSession: vi.fn(async () => null),
  checkCode: vi.fn(),
  joinWithCode: vi.fn(),
  resetWithCode: vi.fn(),
  passwordPrelogin: vi.fn(),
  passwordLogin: vi.fn(),
}));
vi.mock("@/lib/password/derive.js", async (original) => {
  const { fakeKeys: fake } = await import("@/stores/__tests__/password-fakes.js");
  return { ...(await original<typeof import("@/lib/password/derive.js")>()), derivePasswordKeys: vi.fn(fake) };
});

setupRender();

const PASSWORD = "correct horse battery staple";
const riley = { id: "u-riley", email: "riley@example.com", username: "RayRayD" };
const input = (label: string) => document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
const field = () => input("Your code");
const button = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === label);
const heading = () => document.querySelector("h1")?.textContent;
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
  await typeInto(input("Username"), login);
  await typeInto(input("Password"), password);
  await act(async () => document.querySelector<HTMLFormElement>(".auth-form")!.requestSubmit());
}

const submit = () => act(async () => document.querySelector<HTMLFormElement>(".auth-form")!.requestSubmit());

/** The code form, behind "I have a code". */
async function openCodeForm() {
  await act(async () => button("I have a code")!.click());
}

beforeEach(() => {
  localStorage.clear();
  for (const fn of [api.checkCode, api.joinWithCode, api.resetWithCode]) vi.mocked(fn).mockReset();
  vi.mocked(api.getSession).mockReset();
  vi.mocked(api.passwordPrelogin).mockReset().mockResolvedValue({ salt: SALT, kdf: KDF });
  vi.mocked(api.passwordLogin).mockReset();
  useAuthStore.setState({ user: null, loading: false, error: null, signingIn: false, checkingCode: false });
});

describe("the sign-in page", () => {
  it("opens on the username and the password", () => {
    render(<LoginPage />);
    expect(document.activeElement).toBe(input("Username"));
    expect(input("Password").type).toBe("password");
    expect(button("Sign in")?.disabled).toBe(true);
    expect(button("I have a code")).toBeTruthy();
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
  });

  it("says plainly when the login or password is wrong", async () => {
    vi.mocked(api.passwordLogin).mockRejectedValue(new ApiError(401, { error: "Wrong username or password", reason: "invalid" }));
    render(<LoginPage />);
    await signIn("riley", "not it at all");
    await until(() => expect(alertText()).toBe("Wrong username or password."));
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

  it("groups the code's digits as they are typed, and an invite's twelfth leads to choosing a username and password", async () => {
    vi.mocked(api.checkCode).mockResolvedValue({ kind: "invite" });
    vi.mocked(api.joinWithCode).mockResolvedValue({ user: riley, token: "session", vault: { dmVault: null, epoch: 0 } });
    vi.mocked(api.getSession).mockResolvedValue(riley);
    render(<LoginPage />);
    await openCodeForm();
    expect(document.activeElement).toBe(field());
    expect(field().placeholder).toBe("Enter your code");
    await type("48291305");
    expect(field().value).toBe("4829 1305");
    expect(api.checkCode).not.toHaveBeenCalled();
    await type("4829-1305-7612");
    await until(() => expect(heading()).toBe("Create your account"));
    expect(api.checkCode).toHaveBeenCalledTimes(1);
    expect(api.checkCode).toHaveBeenCalledWith("482913057612");

    expect(document.activeElement).toBe(input("Username"));
    expect(document.querySelector(".dm-keys-risks")).toBeTruthy();
    await typeInto(input("Username"), " RayRayD ");
    await typeInto(input("New password"), PASSWORD);
    expect(button("Create account")?.disabled).toBe(true);
    await typeInto(input("Repeat the password"), PASSWORD);
    await submit();
    await until(() => expect(useAuthStore.getState().user).toEqual(riley));
    const sent = vi.mocked(api.joinWithCode).mock.calls[0][0];
    expect(sent).toEqual({ code: "482913057612", username: "RayRayD", salt: sent.salt, kdf: KDF, authKey: (await fakeKeys(PASSWORD, sent.salt)).authKey });
    expect(sent.salt).not.toBe(SALT);
    expect(JSON.stringify(sent)).not.toContain(PASSWORD);
  });

  it("a password code names the account and takes only a new password", async () => {
    vi.mocked(api.checkCode).mockResolvedValue({ kind: "reset", username: "RayRayD" });
    vi.mocked(api.resetWithCode).mockResolvedValue({ user: riley, token: "session", vault: { dmVault: null, epoch: 3 } });
    vi.mocked(api.getSession).mockResolvedValue(riley);
    render(<LoginPage />);
    await openCodeForm();
    await type("482913057612");
    await until(() => expect(heading()).toBe("Choose a new password"));
    expect(input("Username").value).toBe("RayRayD");
    expect(input("Username").readOnly).toBe(true);
    await typeInto(input("New password"), PASSWORD);
    await typeInto(input("Repeat the password"), PASSWORD);
    await submit();
    await until(() => expect(useAuthStore.getState().user).toEqual(riley));
    const sent = vi.mocked(api.resetWithCode).mock.calls[0][0];
    expect(Object.keys(sent).sort()).toEqual(["authKey", "code", "kdf", "salt"]);
    expect(api.joinWithCode).not.toHaveBeenCalled();
  });

  it("a password that won't do, or two that differ, are said before anything is sent; a taken username keeps the code", async () => {
    vi.mocked(api.checkCode).mockResolvedValue({ kind: "invite" });
    vi.mocked(api.joinWithCode)
      .mockRejectedValueOnce(new ApiError(409, { error: "Someone has that username. Choose another.", reason: "username_taken" }))
      .mockResolvedValueOnce({ user: riley, token: "session", vault: { dmVault: null, epoch: 0 } });
    vi.mocked(api.getSession).mockResolvedValue(riley);
    render(<LoginPage />);
    await openCodeForm();
    await type("482913057612");
    await until(() => expect(heading()).toBe("Create your account"));
    await typeInto(input("Username"), "taken");
    await typeInto(input("New password"), "too short");
    await typeInto(input("Repeat the password"), "too short");
    await submit();
    expect(alertText()).toContain("Use at least 12 characters");
    await typeInto(input("New password"), PASSWORD);
    await submit();
    expect(alertText()).toBe("The two passwords don't match.");
    expect(api.joinWithCode).not.toHaveBeenCalled();

    await typeInto(input("Repeat the password"), PASSWORD);
    await submit();
    await until(() => expect(alertText()).toBe("Someone has that username. Choose another."));
    await typeInto(input("Username"), "RayRayD");
    await submit();
    await until(() => expect(useAuthStore.getState().user).toEqual(riley));
    expect(vi.mocked(api.joinWithCode).mock.calls.map(([body]) => [body.code, body.username])).toEqual([
      ["482913057612", "taken"], ["482913057612", "RayRayD"],
    ]);
  });

  it("a code turned down says what to do, and a corrected one is looked up again", async () => {
    vi.mocked(api.checkCode)
      .mockRejectedValueOnce(new ApiError(410, { error: "That code has expired. Ask for a new one.", reason: "expired" }))
      .mockResolvedValueOnce({ kind: "invite" });
    render(<LoginPage />);
    await openCodeForm();
    await type("111122223333");
    await until(() => expect(alertText()).toBe("That code has expired. Ask for a new one."));
    expect(field().getAttribute("aria-invalid")).toBe("true");

    await type("11112222333");
    expect(field().getAttribute("aria-invalid")).toBeNull();
    await type("111122223334");
    await until(() => expect(heading()).toBe("Create your account"));
    expect(alertText()).toBe("");
    expect(api.checkCode).toHaveBeenCalledTimes(2);
  });

  it("Continue sends a code typed in full, as Enter does; going back to the password clears what the code said", async () => {
    vi.mocked(api.checkCode).mockRejectedValue(new ApiError(404, { error: "That code isn't right. Check it, or ask for a new one." }));
    render(<LoginPage />);
    await openCodeForm();
    await type("482913057612");
    await until(() => expect(alertText()).toBe("That code isn't right. Check it, or ask for a new one."));
    await act(async () => button("Continue")!.click());
    await until(() => expect(api.checkCode).toHaveBeenCalledTimes(2));
    await act(async () => button("Sign in with your password")!.click());
    expect(alertText()).toBe("");
    expect(input("Password")).toBeTruthy();
  });
});
