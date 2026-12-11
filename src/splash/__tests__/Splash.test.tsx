import { act } from "react";
import { describe, expect, it } from "vitest";
import { render, root, setupRender } from "@/test/render.js";
import { Splash, type SplashStep } from "../Splash.js";

setupRender();

const status = () => document.querySelector(".splash-status-text")?.textContent;
const percent = () => document.querySelector(".splash-percent")?.textContent ?? null;
const versions = () => document.querySelector(".splash-versions")?.textContent;
const bar = () => document.querySelector<HTMLElement>(".splash-bar")!;
const fill = () => document.querySelector<HTMLElement>(".splash-bar-fill")!;

describe("the launch's splash", () => {
  it("says each step plainly, the percent apart and the versions under the bar", () => {
    const steps: [SplashStep, string, string | null, string][] = [
      [{ phase: "checking" }, "Checking for updates…", null, "Version 0.8.4"],
      [{ phase: "downloading", version: "0.9.0", percent: null }, "Updating…", null, "0.8.4 → 0.9.0"],
      [{ phase: "downloading", version: "0.9.0", percent: 0 }, "Updating", "0%", "0.8.4 → 0.9.0"],
      [{ phase: "downloading", version: "0.9.0", percent: 42 }, "Updating", "42%", "0.8.4 → 0.9.0"],
      [{ phase: "downloading", version: "0.9.0", percent: 100 }, "Updating", "100%", "0.8.4 → 0.9.0"],
      [{ phase: "installing", version: "0.9.0" }, "Installing…", null, "0.8.4 → 0.9.0"],
      [{ phase: "restarting", version: "0.9.0" }, "Restarting…", null, "0.8.4 → 0.9.0"],
      [{ phase: "opening" }, "Starting Flux…", null, "Version 0.8.4"],
    ];
    render(<Splash step={steps[0][0]} current="0.8.4" />);
    for (const [step, said, number, under] of steps) {
      act(() => root.render(<Splash step={step} current="0.8.4" />));
      expect([status(), percent(), versions()]).toEqual([said, number, under]);
      // The ellipsis is one character, never three dots; no emoji, no exclamation marks.
      expect(document.body.textContent).not.toMatch(/\.\.\.|!|\p{Extended_Pictographic}/u);
    }
  });

  it("slides the bar while it checks, as it can't say how far", () => {
    render(<Splash step={{ phase: "checking" }} current="0.8.4" />);
    expect(bar().hasAttribute("data-indeterminate")).toBe(true);
    expect(bar().hasAttribute("aria-valuenow")).toBe(false);
    expect(fill().style.transform).toBe("");
  });

  it("fills the bar with the download, and full while it installs", () => {
    render(<Splash step={{ phase: "downloading", version: "0.9.0", percent: 42 }} current="0.8.4" />);
    expect(bar().hasAttribute("data-indeterminate")).toBe(false);
    expect(bar().getAttribute("aria-valuenow")).toBe("42");
    expect(fill().style.transform).toBe("translateX(-58%)");
    act(() => root.render(<Splash step={{ phase: "installing", version: "0.9.0" }} current="0.8.4" />));
    expect(fill().style.transform).toBe("translateX(0%)");
  });

  it("keeps the mark, the status, the bar and the versions in one column, in that order", () => {
    render(<Splash step={{ phase: "downloading", version: "10.20.300-beta.4", percent: 7 }} current="0.8.4" />);
    const card = document.querySelector(".splash-card")!;
    expect([...card.children].map((c) => c.getAttribute("class"))).toEqual([
      "splash-mark",
      "splash-status",
      "splash-bar",
      "splash-versions",
    ]);
  });
});
