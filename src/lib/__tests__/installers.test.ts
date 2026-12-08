// @vitest-environment node
// The installers' look (docs/DESIGN.md, "Installers"). The Mac disk image's background is drawn around
// where Finder puts the two icons, and the Windows pages place bitmaps cut from the same drawings
// (scripts/installer-art/draw.mjs); this keeps tauri.conf.json, the art and the NSIS layout in step,
// and the NSIS template in step with the Tauri CLI it was taken from.
import { existsSync, readFileSync } from "fs";
import { resolve } from "path";
import { describe, expect, it } from "vitest";

type Point = { x: number; y: number };
type Conf = {
  bundle: {
    macOS: { dmg: { background: string; windowSize: { width: number; height: number }; appPosition: Point; applicationFolderPosition: Point } };
    windows: { nsis: { template: string; installerHooks: string; installerIcon: string } };
  };
};

const root = resolve(__dirname, "../../..");
const text = (path: string) => readFileSync(`${root}/${path}`, "utf8");
const { dmg } = (JSON.parse(text("src-tauri/tauri.conf.json")) as Conf).bundle.macOS;
const { nsis } = (JSON.parse(text("src-tauri/tauri.conf.json")) as Conf).bundle.windows;
const draw = text("scripts/installer-art/draw.mjs");
const ui = text("src-tauri/windows/flux-ui.nsh");
const template = text("src-tauri/windows/installer.nsi");

/** A `{ name: number, ... }` object exported by draw.mjs. */
function drawn(name: string): Record<string, number> {
  const body = new RegExp(`export const ${name} = \\{([^}]*)\\}`).exec(draw)?.[1] ?? "";
  return Object.fromEntries([...body.matchAll(/(\w+): (\d+)/g)].map((m) => [m[1], Number(m[2])]));
}
const DMG = /export const DMG = \{ w: (\d+), h: (\d+), app: \[(\d+), (\d+)\], apps: \[(\d+), (\d+)\] \}/.exec(draw)!.slice(1).map(Number);
const define = (name: string) => Number(new RegExp(`^!define ${name} (\\d+)$`, "m").exec(ui)?.[1]);

/** The width and height of every picture in a TIFF, in file order. */
function tiffSizes(buf: Buffer): number[][] {
  const le = buf.toString("latin1", 0, 2) === "II";
  const u16 = (o: number) => (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
  const u32 = (o: number) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
  const sizes: number[][] = [];
  for (let ifd = u32(4); ifd; ifd = u32(ifd + 2 + u16(ifd) * 12)) {
    const tags: Record<number, number> = {};
    for (let i = 0; i < u16(ifd); i++) {
      const e = ifd + 2 + i * 12;
      tags[u16(e)] = u16(e + 2) === 3 ? u16(e + 8) : u32(e + 8);
    }
    sizes.push([tags[256], tags[257]]);
  }
  return sizes;
}

describe("the Mac disk image", () => {
  it("puts Flux and Applications where its background is drawn around them", () => {
    const [w, h, appX, appY, appsX, appsY] = DMG;
    expect(dmg.windowSize).toEqual({ width: w, height: h });
    expect(dmg.appPosition).toEqual({ x: appX, y: appY });
    expect(dmg.applicationFolderPosition).toEqual({ x: appsX, y: appsY });
  });

  it("has a background holding a 1x and a 2x picture of the window", () => {
    const tiff = readFileSync(`${root}/src-tauri/${dmg.background}`);
    expect(tiffSizes(tiff)).toEqual([[DMG[0], DMG[1]], [DMG[0] * 2, DMG[1] * 2]]);
  });
});

describe("the Windows installer", () => {
  it("is built from Flux's template, with its page layer and Flux's icon", () => {
    for (const path of [nsis.template, nsis.installerHooks, nsis.installerIcon]) expect(existsSync(`${root}/src-tauri/${path}`)).toBe(true);
    expect(template).toContain('!include "{{installer_hooks}}"');
    expect(template).toContain("!insertmacro FLUX_UI_INSTALLER");
    expect(template).toContain("!insertmacro FLUX_UI_UNINSTALLER");
    // The uninstaller wears Flux's icon too, not NSIS's.
    expect(template).toContain('!define MUI_UNICON "${INSTALLERICON}"');
  });

  it("has a template taken from the Tauri CLI the build uses", () => {
    const lock = JSON.parse(text("package-lock.json")) as { packages: Record<string, { version: string }> };
    const cli = lock.packages["node_modules/@tauri-apps/cli"].version;
    // A new CLI brings a new template of its own: merge it in, then move this pin.
    expect(/^; tauri-cli-version: (\S+)$/m.exec(template)?.[1]).toBe(cli);
  });

  it("places its bitmaps where the art was cut from the drawings", () => {
    const page = drawn("PAGE"), mark = drawn("MARK"), figure = drawn("FIGURE");
    expect([define("FLUX_W"), define("FLUX_H")]).toEqual([page.w, 361]);
    expect([define("FLUX_MARK_X"), define("FLUX_MARK_Y")]).toEqual([mark.x, mark.y]);
    expect([define("FLUX_FIGURE_X"), define("FLUX_FIGURE_Y")]).toEqual([figure.x, figure.y]);
  });

  it("has every bitmap the pages load at each scale, at the size its rectangle has there", () => {
    const pieces = [...ui.matchAll(/!insertmacro FLUX_ART (\w+)/g)].map((m) => m[1]);
    expect(new Set(pieces)).toEqual(new Set(["mark", "welcome", "installing", "finish", "uninstall"]));
    for (const piece of pieces) {
      const r = drawn(piece === "mark" ? "MARK" : "FIGURE");
      for (const percent of [100, 125, 150, 200]) {
        const bmp = readFileSync(`${root}/src-tauri/windows/art/${piece}-${percent}.bmp`);
        const s = percent / 100;
        expect(bmp.toString("latin1", 0, 2)).toBe("BM");
        // Width, height (bottom-up), 4 bits a pixel, uncompressed: what LoadImage reads everywhere.
        expect([bmp.readInt32LE(18), bmp.readInt32LE(22), bmp.readUInt16LE(28), bmp.readUInt32LE(30)]).toEqual([Math.round(r.w * s), Math.round(r.h * s), 4, 0]);
      }
    }
  });

  it("carries the fonts its words are set in, with their licence", () => {
    for (const font of [...ui.matchAll(/\\fonts\\([\w-]+\.ttf)"/g)].map((m) => m[1])) expect(existsSync(`${root}/src-tauri/windows/fonts/${font}`)).toBe(true);
    expect(text("src-tauri/windows/fonts/OFL.txt")).toContain("SIL Open Font License");
  });
});
