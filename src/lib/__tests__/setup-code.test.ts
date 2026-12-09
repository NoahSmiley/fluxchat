import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api/base.js";
import * as api from "@/lib/api/index.js";
import {
  codeDigits, forgetPasswordToken, groupCode, holdsPasswordToken, passwordTokenHash, passwordTokenUsable, sha256Hex, signInWithCode,
} from "@/lib/setup-code.js";

vi.mock("@/lib/api/index.js", () => ({
  redeemSetupCode: vi.fn(),
  setupCodePasswordUsable: vi.fn(),
}));

const TOKEN = "b".repeat(64);
const keep = (kept: object) => localStorage.setItem("flux-setup-code", JSON.stringify(kept));
const kept = () => JSON.parse(localStorage.getItem("flux-setup-code") ?? "null");

beforeEach(() => {
  localStorage.clear();
  vi.mocked(api.redeemSetupCode).mockReset();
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
  it("sends the server only the commitment (the hash of the token's hash), and keeps the token for the account it signs in", async () => {
    vi.mocked(api.redeemSetupCode).mockResolvedValue({ user: { id: "u1", email: "r@x", username: "r" }, token: "t", passwordToken: true });
    await signInWithCode("482913057612");
    const sent = vi.mocked(api.redeemSetupCode).mock.calls[0][0];
    const { userId, passwordToken } = kept();
    expect(userId).toBe("u1");
    expect(passwordToken).toMatch(/^[0-9a-f]{64}$/);
    // No setup pass any more: setting up is confirmed with the password the member chooses.
    // The commitment: the credential that chooses the password (the token's hash) isn't sent here.
    expect(sent).toEqual({ code: "482913057612", passwordToken: await sha256Hex(await sha256Hex(passwordToken)) });
    expect(holdsPasswordToken("u1")).toBe(true);
    expect(await passwordTokenHash("u1")).toBe(await sha256Hex(passwordToken));
  });

  it("keeps nothing when Athion didn't keep the token (the account has a password)", async () => {
    vi.mocked(api.redeemSetupCode).mockResolvedValue({ user: { id: "u1", email: "r@x", username: "r" }, token: "t", passwordToken: false });
    await signInWithCode("482913057612");
    expect(kept()).toBeNull();
    expect(holdsPasswordToken("u1")).toBe(false);
  });

  it("keeps nothing when the code is turned down", async () => {
    vi.mocked(api.redeemSetupCode).mockRejectedValue(new ApiError(410, { error: "That code was already used. Ask for a new one." }));
    await expect(signInWithCode("482913057612")).rejects.toThrow("That code was already used. Ask for a new one.");
    expect(kept()).toBeNull();
  });
});

describe("the password token", () => {
  it("is this account's only, and a 0.7 app's setup pass beside it is dropped", async () => {
    keep({ userId: "u1", pass: "a".repeat(64), passwordToken: TOKEN });
    expect(holdsPasswordToken("u2")).toBe(false);
    expect(await passwordTokenHash("u2")).toBeNull();
    expect(holdsPasswordToken("u1")).toBe(true);
    expect(kept()).toEqual({ userId: "u1", passwordToken: TOKEN });
    forgetPasswordToken("u2");
    expect(holdsPasswordToken("u1")).toBe(true);
    forgetPasswordToken("u1");
    expect(kept()).toBeNull();
  });

  it("asks Athion with the commitment, and forgets a token it no longer takes", async () => {
    keep({ userId: "u1", passwordToken: TOKEN });
    vi.mocked(api.setupCodePasswordUsable).mockResolvedValueOnce({ usable: true }).mockResolvedValueOnce({ usable: false });
    expect(await passwordTokenUsable("u1")).toBe(true);
    expect(api.setupCodePasswordUsable).toHaveBeenCalledWith(await sha256Hex(await sha256Hex(TOKEN)));
    expect(await passwordTokenUsable("u1")).toBe(false);
    expect(holdsPasswordToken("u1")).toBe(false);
    expect(await passwordTokenUsable("u1")).toBe(false);
    expect(api.setupCodePasswordUsable).toHaveBeenCalledTimes(2);
  });

  it("a server out of reach keeps the token for next time", async () => {
    keep({ userId: "u1", passwordToken: TOKEN });
    vi.mocked(api.setupCodePasswordUsable).mockRejectedValue(new TypeError("Failed to fetch"));
    expect(await passwordTokenUsable("u1")).toBe(false);
    expect(holdsPasswordToken("u1")).toBe(true);
  });
});
