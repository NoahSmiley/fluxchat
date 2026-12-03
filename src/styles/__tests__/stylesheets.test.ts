import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative, resolve } from "path";

const SRC = resolve(__dirname, "../..");

function cssFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "__tests__" ? [] : cssFiles(path);
    return name.endsWith(".css") ? [path] : [];
  });
}

/** Declarations as "file:line value", comments stripped. */
function declarations(property: string): string[] {
  return cssFiles(SRC).flatMap((file) => {
    const lines = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " ")).split("\n");
    return lines.flatMap((line, i) => {
      const match = line.match(new RegExp(`(?:^|[\\s;{])${property}\\s*:\\s*([^;}]+)`));
      return match ? [`${relative(SRC, file)}:${i + 1} ${match[1].trim()}`] : [];
    });
  });
}

describe("stylesheets", () => {
  it("use only the layer tokens for z-index (docs/DESIGN.md, Layers)", () => {
    const stray = declarations("z-index").filter((d) => !/ var\(--z-(sticky|rail|dropdown|popover|modal|toast|tooltip)\)$/.test(d));
    expect(stray).toEqual([]);
  });

  it("have no decorative keyframes the spec removed", () => {
    const css = cssFiles(SRC).map((f) => readFileSync(f, "utf8")).join("\n");
    for (const name of ["ring-spin", "ring-wave", "ring-pulse", "ring-neon", "app-border", "vinyl-spin", "sidebar-glow-pulse"]) {
      expect(css, name).not.toMatch(new RegExp(`@keyframes ${name}`));
    }
  });
});
