// Review 7 PoC (2026-12-08, 7fbc1227): the first-password credential is a value Flux's server is
// handed at the code's redemption and again on every start of the app until the member chooses a
// password (the usability check), for up to a year (Athion FIRST_PASSWORD_TTL_MS). Fails while so.
import { beforeEach, expect, it, vi } from "vitest";
import * as api from "@/lib/api/index.js";
import { passwordTokenHash, passwordTokenUsable, signInWithCode } from "@/lib/setup-code.js";

vi.mock("@/lib/api/index.js", () => ({
  redeemSetupCode: vi.fn(),
  setupCodePasswordUsable: vi.fn(),
}));

beforeEach(() => {
  localStorage.clear();
});

it("R7-5. what chooses the first password (POST /auth/password/first passwordToken) is not what the server saw before", async () => {
  vi.mocked(api.redeemSetupCode).mockResolvedValue({ user: { id: "u1", email: "r@x", username: "r" }, token: "t", passwordToken: true });
  vi.mocked(api.setupCodePasswordUsable).mockResolvedValue({ usable: true });
  await signInWithCode("482913057612");
  const atRedemption = vi.mocked(api.redeemSetupCode).mock.calls[0][0].passwordToken;
  // Every start (stores/crypto.ts initialize -> checkFirstPassword) asks whether it still works.
  await passwordTokenUsable("u1");
  const atEveryStart = vi.mocked(api.setupCodePasswordUsable).mock.calls[0][0];
  // stores/crypto.ts choosePassword sends this as `passwordToken`; Athion's flux/first-password
  // compares it with the stored hash as it is (lib/setup-codes.ts chooseFirstPassword).
  const credential = await passwordTokenHash("u1");
  expect({ sameAsRedemption: credential === atRedemption, sameAsEveryStart: credential === atEveryStart })
    .toEqual({ sameAsRedemption: false, sameAsEveryStart: false });
});
