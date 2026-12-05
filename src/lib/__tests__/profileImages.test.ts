import { describe, it, expect } from "vitest";
import { avatarUrl, storedProfileImageUrl } from "@/lib/profileImages.js";

const NAME = `${"0f".repeat(32)}.png`;

describe("profile images", () => {
  it("loads a stored avatar from the server this app talks to, whatever address the URL names", () => {
    for (const value of [`https://flux.athion.me/api/profile-images/${NAME}`, `http://localhost:3001/api/profile-images/${NAME}`, `/api/profile-images/${NAME}`]) {
      expect(storedProfileImageUrl(value)).toBe(`/api/profile-images/${NAME}`);
      expect(avatarUrl(value)).toBe(`/api/profile-images/${NAME}`);
    }
  });

  it("passes other avatars on as they are, and has none for an empty value", () => {
    const inline = "data:image/png;base64,iVBORw0KGgo=";
    expect(avatarUrl(inline)).toBe(inline);
    expect(storedProfileImageUrl(inline)).toBeUndefined();
    expect(avatarUrl("https://example.com/me.png")).toBe("https://example.com/me.png");
    expect(avatarUrl(null)).toBeUndefined();
    expect(avatarUrl("")).toBeUndefined();
  });

  it("takes only exact stored names", () => {
    for (const value of [
      `/api/profile-images/${NAME}?x=1`,
      `/api/profile-images/${"0F".repeat(32)}.png`,
      `/api/profile-images/${"0f".repeat(31)}.png`,
      `/api/files/${NAME}`,
      `javascript:/api/profile-images/${NAME}`,
    ]) {
      expect(storedProfileImageUrl(value)).toBeUndefined();
    }
  });
});
