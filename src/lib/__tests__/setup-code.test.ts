import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api/base.js";
import * as api from "@/lib/api/index.js";
import {
  choosePasswordFragment, choosePasswordUrl, codeDigits, groupCode, holdsPasswordToken, holdsSetupPass, passwordTokenUsable,
  setupCodeGrant, sha256Hex, signInWithCode,
} from "@/lib/setup-code.js";

vi.mock("@/lib/api/index.js", () => ({
  redeemSetupCode: vi.fn(),
  approveWithSetupCode: vi.fn(),
  setupCodePasswordUsable: vi.fn(),
}));

const PASS = "a".repeat(64);
const TOKEN = "b".repeat(64);
const keep = (kept: object) => localStorage.setItem("flux-setup-code", JSON.stringify(kept));
const kept = () => JSON.parse(localStorage.getItem("flux-setup-code") ?? "null");
const setup = { action: "setup", keyId: "k".repeat(43) } as const;

beforeEach(() => {
  localStorage.clear();
  vi.mocked(api.redeemSetupCode).mockReset();
  vi.mocked(api.approveWithSetupCode).mockReset();
  vi.mocked(api.setupCodePasswordUsable).mockReset();
});

describe("typing a code", () => {
  it("keeps up to 12 digits, grouped in fours as they are typed", () => {
    expect(codeDigits("4829-1305 7612 99")).toBe("482913057612");
    expect(codeDigits("48a2b9")).toBe("4829");
    expect(groupCode("4829")).toBe("4829");
    expect(groupCode("48291")).toBe("4829 1");
    expect(groupCode("482913057612")).toBe("4829 1305 7612");
  });
});

describe("signing in with a code", () => {
  it("sends the server only the secrets' hashes, and keeps the secrets for the account it signs in", async () => {
    vi.mocked(api.redeemSetupCode).mockResolvedValue({ user: { id: "u1", email: "r@x", username: "r" }, token: "t", passwordToken: true });
    await signInWithCode("482913057612");
    const sent = vi.mocked(api.redeemSetupCode).mock.calls[0][0];
    const { userId, pass, passwordToken } = kept();
    expect(userId).toBe("u1");
    expect(pass).toMatch(/^[0-9a-f]{64}$/);
    expect(passwordToken).toMatch(/^[0-9a-f]{64}$/);
    expect(pass).not.toBe(passwordToken);
    expect(sent).toEqual({ code: "482913057612", pass: await sha256Hex(pass), passwordToken: await sha256Hex(passwordToken) });
    expect(JSON.stringify(sent)).not.toContain(pass);
    expect(holdsSetupPass("u1") && holdsPasswordToken("u1")).toBe(true);
  });

  it("drops the password token Athion didn't keep (the account has a password)", async () => {
    vi.mocked(api.redeemSetupCode).mockResolvedValue({ user: { id: "u1", email: "r@x", username: "r" }, token: "t", passwordToken: false });
    await signInWithCode("482913057612");
    expect(kept().passwordToken).toBeNull();
    expect(holdsSetupPass("u1")).toBe(true);
    expect(choosePasswordFragment("u1")).toBe("");
  });

  it("keeps nothing when the code is turned down", async () => {
    vi.mocked(api.redeemSetupCode).mockRejectedValue(new ApiError(410, { error: "That code was already used. Ask for a new one." }));
    await expect(signInWithCode("482913057612")).rejects.toThrow("That code was already used. Ask for a new one.");
    expect(kept()).toBeNull();
  });
});

describe("the code's approval for setting up", () => {
  it("is asked for setting up only, and only with this account's pass", async () => {
    keep({ userId: "u1", pass: PASS, passwordToken: TOKEN });
    vi.mocked(api.approveWithSetupCode).mockResolvedValue({ status: "complete", grant: "g" });
    expect(await setupCodeGrant({ action: "remove", deviceId: "d", keyId: "k".repeat(43) }, "u1")).toBeNull();
    expect(await setupCodeGrant({ action: "start-over", keyId: "k".repeat(43) }, "u1")).toBeNull();
    expect(await setupCodeGrant(setup, "u2")).toBeNull();
    expect(await setupCodeGrant(setup, undefined)).toBeNull();
    expect(api.approveWithSetupCode).not.toHaveBeenCalled();
    expect(await setupCodeGrant(setup, "u1")).toBe("g");
    expect(api.approveWithSetupCode).toHaveBeenCalledWith({ ...setup, pass: PASS });
  });

  it("a pass the server no longer takes is forgotten, and saying so stops Athion's page from opening by itself", async () => {
    keep({ userId: "u1", pass: PASS, passwordToken: TOKEN });
    vi.mocked(api.approveWithSetupCode).mockRejectedValue(new ApiError(403, { error: "no" }));
    await expect(setupCodeGrant(setup, "u1")).rejects.toThrow("Your code couldn't approve this");
    expect(holdsSetupPass("u1")).toBe(false);
    expect(holdsPasswordToken("u1")).toBe(true);
    expect(await setupCodeGrant(setup, "u1")).toBeNull();
  });

  it("a server out of reach keeps the pass for next time", async () => {
    keep({ userId: "u1", pass: PASS, passwordToken: null });
    vi.mocked(api.approveWithSetupCode).mockRejectedValue(new TypeError("Failed to fetch"));
    await expect(setupCodeGrant(setup, "u1")).rejects.toThrow();
    expect(holdsSetupPass("u1")).toBe(true);
  });
});

describe("choosing a password later", () => {
  it("Athion's pages get the token in the fragment, for its account only", () => {
    keep({ userId: "u1", pass: null, passwordToken: TOKEN });
    expect(choosePasswordFragment("u1")).toBe(`#first=${TOKEN}`);
    expect(choosePasswordFragment("u2")).toBe("");
    expect(choosePasswordUrl("u1")).toBe(`https://www.athion.me/auth/password#t=${TOKEN}`);
    expect(choosePasswordUrl("u2")).toBeNull();
  });

  it("asks Athion with the token's hash, and forgets a token it no longer takes", async () => {
    keep({ userId: "u1", pass: PASS, passwordToken: TOKEN });
    vi.mocked(api.setupCodePasswordUsable).mockResolvedValueOnce({ usable: true }).mockResolvedValueOnce({ usable: false });
    expect(await passwordTokenUsable("u1")).toBe(true);
    expect(api.setupCodePasswordUsable).toHaveBeenCalledWith(await sha256Hex(TOKEN));
    expect(await passwordTokenUsable("u1")).toBe(false);
    expect(holdsPasswordToken("u1")).toBe(false);
    expect(holdsSetupPass("u1")).toBe(true);
    expect(await passwordTokenUsable("u1")).toBe(false);
    expect(api.setupCodePasswordUsable).toHaveBeenCalledTimes(2);
  });
});
