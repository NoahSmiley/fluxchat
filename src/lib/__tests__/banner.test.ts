import { describe, it, expect } from "vitest";
import { bannerBackground, bannerUrl } from "@/lib/banner.js";

const NAME = `${"ab".repeat(32)}.jpg`;

describe("bannerBackground", () => {
  it("is undefined without a header", () => {
    expect(bannerBackground(null)).toBeUndefined();
    expect(bannerBackground("")).toBeUndefined();
  });

  it("renders a header the server keeps, loaded from the server this app talks to", () => {
    for (const value of [`https://flux.athion.me/api/profile-images/${NAME}`, `http://localhost:3001/api/profile-images/${NAME}`, `/api/profile-images/${NAME}`]) {
      expect(bannerBackground(value)).toBe(`url("/api/profile-images/${NAME}") center/cover no-repeat`);
    }
  });

  it("renders an inline header from before the server kept them as files", () => {
    const upload = "data:image/jpeg;base64,/9j/4AAQSkZJRg+/=";
    expect(bannerBackground(upload)).toBe(`url("${upload}") center/cover no-repeat`);
  });

  it("ignores anything that isn't an uploaded image, including CSS injection and other addresses", () => {
    expect(bannerBackground('data:image/png;base64,AAAA"), url("https://example.com/t.png')).toBeUndefined();
    expect(bannerBackground("data:text/html;base64,AAAA")).toBeUndefined();
    expect(bannerBackground("linear-gradient(135deg, #000428, #004e92)")).toBeUndefined();
    expect(bannerBackground("https://example.com/header.jpg")).toBeUndefined();
    expect(bannerBackground(`https://example.com/api/profile-images/${NAME}") , url("https://example.com/x.png`)).toBeUndefined();
    expect(bannerBackground(`/api/profile-images/../${NAME}`)).toBeUndefined();
    expect(bannerUrl(`/api/profile-images/${"ab".repeat(32)}.svg`)).toBeUndefined();
  });
});
