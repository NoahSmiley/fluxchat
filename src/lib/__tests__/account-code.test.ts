import { describe, expect, it } from "vitest";
import { codeDigits, groupCode } from "@/lib/account-code.js";

describe("typing a code", () => {
  it("keeps up to 12 digits, grouped in fours as they are typed", () => {
    expect(codeDigits("4829-1305 7612 99")).toBe("482913057612");
    expect(codeDigits("48a2b9")).toBe("4829");
    expect(groupCode("4829")).toBe("4829");
    expect(groupCode("48291")).toBe("4829 1");
    expect(groupCode("482913057612")).toBe("4829 1305 7612");
  });
});
