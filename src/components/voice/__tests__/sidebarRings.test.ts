import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(join(__dirname, "../styles/voice-sidebar.css"), "utf8");

// Avatar.tsx: ring width max(size * 0.075, 2) up to 4.5; Avatar.css: gap clamp(1.5, size * 0.05, 3).
const reach = (size: number) => Math.min(Math.max(size * 0.075, 2), 4.5) + Math.min(Math.max(size * 0.05, 1.5), 3);

describe("people in a room in the sidebar", () => {
  it("leave room between two speaking rings", () => {
    const row = /\.voice-user \{[^}]*?height:\s*(\d+)px/.exec(css);
    expect(row).not.toBeNull();
    const pitch = Number(row![1]);
    const face = 24;
    const between = pitch - face - 2 * reach(face);
    expect(between).toBeGreaterThanOrEqual(4);
  });
});
