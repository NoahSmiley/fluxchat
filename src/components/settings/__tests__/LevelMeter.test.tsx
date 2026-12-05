import { describe, it, expect } from "vitest";
import { LevelMeter } from "@/components/settings/LevelMeter.js";
import { container, render, setupRender } from "@/test/render.js";

setupRender();

describe("LevelMeter", () => {
  // A width or left that changes at the mic test's 10 Hz lays the page out at every frame of
  // every transition; transforms are the compositor's alone.
  it("moves its fill and peak tick by transform, never by size or position", () => {
    render(<LevelMeter label="Input" dbfs={-30} />);

    const fill = container.querySelector<HTMLElement>(".level-meter-fill")!;
    const peak = container.querySelector<HTMLElement>(".level-meter-peak")!;
    expect(fill.style.transform).toBe("scaleX(0.500)");
    expect(peak.style.transform).toBe("translateX(50.0%)");
    for (const el of [fill, peak]) {
      expect(el.style.width).toBe("");
      expect(el.style.left).toBe("");
    }
  });

  it("is empty with no signal", () => {
    render(<LevelMeter label="Input" dbfs={undefined} />);
    expect(container.querySelector<HTMLElement>(".level-meter-fill")!.style.transform).toBe("scaleX(0.000)");
    expect(container.querySelector(".level-meter-peak")).toBeNull();
  });

  it("stops at full scale", () => {
    render(<LevelMeter label="Input" dbfs={3} />);
    expect(container.querySelector<HTMLElement>(".level-meter-fill")!.style.transform).toBe("scaleX(1.000)");
    expect(container.querySelector<HTMLElement>(".level-meter-peak")!.style.transform).toBe("translateX(100.0%)");
  });
});
