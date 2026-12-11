import { act } from "react";
import { describe, expect, it } from "vitest";
import { render, root, setupRender } from "@/test/render.js";
import { Splash, type SplashStep } from "../Splash.js";

setupRender();

const line = () => document.querySelector(".splash-line")?.textContent;
const detail = () => document.querySelector(".splash-detail")?.textContent;

describe("the launch's splash", () => {
  it("says each step in one line, the versions under it, with no emoji or exclamation", () => {
    const steps: [SplashStep, string, string][] = [
      [{ phase: "checking" }, "Checking for updates…", "Flux 0.8.4"],
      [{ phase: "downloading", version: "0.9.0", percent: null }, "Updating Flux…", "0.8.4 to 0.9.0"],
      [{ phase: "downloading", version: "0.9.0", percent: 42 }, "Updating Flux… 42%", "0.8.4 to 0.9.0"],
      [{ phase: "installing", version: "0.9.0" }, "Installing the update…", "0.8.4 to 0.9.0"],
      [{ phase: "restarting", version: "0.9.0" }, "Starting Flux 0.9.0…", "0.8.4 to 0.9.0"],
      [{ phase: "opening" }, "Starting Flux…", "Flux 0.8.4"],
    ];
    render(<Splash step={steps[0][0]} current="0.8.4" />);
    for (const [step, said, versions] of steps) {
      act(() => root.render(<Splash step={step} current="0.8.4" />));
      expect([line(), detail()]).toEqual([said, versions]);
      expect(document.body.textContent).not.toMatch(/[!\p{Extended_Pictographic}]/u);
    }
  });

  it("turns while it checks", () => {
    render(<Splash step={{ phase: "checking" }} current="0.8.4" />);
    expect(document.querySelector(".ui-spinner")).not.toBeNull();
    expect(document.querySelector(".splash-track")).toBeNull();
  });

  it("fills a line with the download, the percent in words beside it", () => {
    render(<Splash step={{ phase: "downloading", version: "0.9.0", percent: 42 }} current="0.8.4" />);
    const bar = document.querySelector('[role="progressbar"][aria-label="Downloading the update"]')!;
    expect(bar.getAttribute("aria-valuenow")).toBe("42");
    expect(document.querySelector<HTMLElement>(".splash-fill")!.style.transform).toBe("scaleX(0.42)");
    expect(document.querySelector(".ui-spinner")).toBeNull();
  });
});
