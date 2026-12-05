import { describe, it, expect } from "vitest";
import { bannerBackground } from "@/lib/banner.js";

describe("bannerBackground", () => {
  it("is undefined without a header", () => {
    expect(bannerBackground(null)).toBeUndefined();
    expect(bannerBackground("")).toBeUndefined();
  });

  it("renders an uploaded header image", () => {
    const upload = "data:image/jpeg;base64,/9j/4AAQSkZJRg+/=";
    expect(bannerBackground(upload)).toBe(`url("${upload}") center/cover no-repeat`);
  });

  it("ignores anything that isn't an uploaded image, including CSS injection", () => {
    expect(bannerBackground('data:image/png;base64,AAAA"), url("https://example.com/t.png')).toBeUndefined();
    expect(bannerBackground("data:text/html;base64,AAAA")).toBeUndefined();
    expect(bannerBackground("linear-gradient(135deg, #000428, #004e92)")).toBeUndefined();
  });
});
