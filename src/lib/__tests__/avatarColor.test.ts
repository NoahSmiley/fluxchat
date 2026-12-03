import { describe, it, expect } from "vitest";
import { avatarColor, bannerBackground } from "@/lib/avatarColor.js";

const PALETTE = [
  "#e06c75", "#e5c07b", "#98c379", "#56b6c2", "#61afef",
  "#c678dd", "#d19a66", "#be5046", "#7ec8e3", "#c3e88d",
];

describe("avatarColor", () => {
  it("returns the same palette color for the same name", () => {
    expect(avatarColor("alice")).toBe(avatarColor("alice"));
    expect(PALETTE).toContain(avatarColor("alice"));
    expect(PALETTE).toContain(avatarColor("anotheruser"));
  });

  it("returns the first color for a missing name", () => {
    expect(avatarColor(null)).toBe(PALETTE[0]);
    expect(avatarColor(undefined)).toBe(PALETTE[0]);
  });
});

describe("bannerBackground", () => {
  it("is undefined without a banner", () => {
    expect(bannerBackground(null, null)).toBeUndefined();
    expect(bannerBackground("", 3)).toBeUndefined();
  });

  it("renders preset banners", () => {
    expect(bannerBackground("space", null)).toBe("linear-gradient(135deg, #000428, #004e92)");
    expect(bannerBackground("wyrm_manuscript", null)).toBe("url(/banners/wyrm_manuscript.jpg) center/cover no-repeat");
    expect(bannerBackground("doppler", 42)).toContain("gradient");
  });

  it("renders an uploaded header image", () => {
    const upload = "data:image/jpeg;base64,/9j/4AAQSkZJRg+/=";
    expect(bannerBackground(upload, null)).toBe(`url("${upload}") center/cover no-repeat`);
  });

  it("ignores data URLs that could inject CSS", () => {
    expect(bannerBackground('data:image/png;base64,AAAA"), url("https://example.com/t.png', null)).toBeUndefined();
    expect(bannerBackground("data:text/html;base64,AAAA", null)).toBeUndefined();
  });
});
