// @vitest-environment node
// The installers' look (docs/DESIGN.md, "Installers"). The Mac disk image's background is drawn around
// where Finder puts the two icons. On Windows the Athion mark's tail runs straight into the level line,
// which is the progress bar while Flux installs: the mark's bitmap (scripts/installer-art) has to end
// on the very pixels where flux-ui.nsh starts the bar, on its rows, in its grey, at every scale. This
// keeps tauri.conf.json, the art and the NSIS layout in step, and the NSIS template in step with the
// Tauri CLI it was taken from.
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
const hexDefine = (name: string) => parseInt(new RegExp(`^!define ${name} ([0-9A-F]{6})$`, "m").exec(ui)?.[1] ?? "", 16);
const SCALES = [100, 125, 150, 200];
/** A 100% pixel value at a scale, as flux-ui.nsh rounds it: (v * percent + 50) / 100, integer. */
const px = (v: number, percent: number) => Math.floor((v * percent + 50) / 100);

/** An 8-bit, bottom-up BMP's size and the grey at a pixel (x, y from the top left). */
function readBmp(path: string) {
  const b = readFileSync(`${root}/${path}`);
  const w = b.readInt32LE(18), h = b.readInt32LE(22), stride = Math.ceil(w / 4) * 4, offset = b.readUInt32LE(10);
  expect(b.readUInt16LE(28)).toBe(8);
  // The palette is grey: index i is (i, i, i).
  return { w, h, at: (x: number, y: number) => b[54 + b[offset + (h - 1 - y) * stride + x] * 4] };
}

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

  it("lays out the mark, the headlines and the line as the art was drawn for", () => {
    const mark = drawn("MARK"), head = drawn("HEAD"), line = drawn("LINE"), weight = drawn("WEIGHT");
    expect([define("FLUX_W"), define("FLUX_H")]).toEqual([drawn("PAGE").w, 361]);
    expect([define("FLUX_MARK_X"), define("FLUX_MARK_Y")]).toEqual([mark.x, mark.y]);
    expect([define("FLUX_HEAD_X"), define("FLUX_HEAD_Y")]).toEqual([head.x, head.y]);
    expect([define("FLUX_LINE_X"), define("FLUX_LINE_END"), define("FLUX_LINE_Y")]).toEqual([line.x, line.end, line.y]);
    for (const percent of SCALES) expect(define(`FLUX_WEIGHT_${percent}`)).toBe(weight[percent]);
    // The bar, the finished line and the track take draw.mjs's greys.
    const grey = (name: string) => Number(new RegExp(`export const ${name} = (0x[0-9a-f]+);`).exec(draw)![1]);
    expect(hexDefine("FLUX_BRIGHT")).toBe(grey("BRIGHT") * 0x010101);
    expect(hexDefine("FLUX_TRACK")).toBe(grey("TRACK") * 0x010101);
    expect(ui).toContain("SendMessage $0 ${PBM_SETBARCOLOR} 0 0x${FLUX_BRIGHT}");
    expect(ui).toContain("SendMessage $0 ${PBM_SETBKCOLOR} 0 0x${FLUX_TRACK}");
  });

  it("ends the mark's tail exactly where the bar begins, on its rows and in its grey, at every scale", () => {
    const mark = drawn("MARK"), line = drawn("LINE"), weight = drawn("WEIGHT");
    const bright = Number(/export const BRIGHT = (0x[0-9a-f]+);/.exec(draw)![1]);
    for (const percent of SCALES) {
      const bmp = readBmp(`src-tauri/windows/art/mark-${percent}.bmp`);
      const x0 = px(mark.x, percent), y0 = px(mark.y, percent);
      const barX = px(line.x, percent), barY = px(line.y, percent), t = weight[percent];
      // The bitmap's last column is the one before the bar's first.
      expect(x0 + bmp.w).toBe(barX);
      for (let x = bmp.w - 8; x < bmp.w; x++) {
        for (let y = barY - 1 - y0; y <= barY + t - y0; y++) {
          const inLine = y + y0 >= barY && y + y0 < barY + t;
          expect(bmp.at(x, y), `${percent}%: ${x + x0},${y + y0}`).toBe(inLine ? bright : 0);
        }
      }
    }
  });

  it("has every bitmap the pages load at each scale, as 8-bit uncompressed grey", () => {
    const pieces = [...ui.matchAll(/!insertmacro FLUX_ART ([\w-]+)/g)].map((m) => m[1]);
    expect(new Set(pieces)).toEqual(new Set(["mark", "head-welcome", "head-installing", "head-updating", "head-finish", "head-uninstall", "head-uninstalling"]));
    for (const piece of pieces) {
      for (const percent of SCALES) {
        const bmp = readFileSync(`${root}/src-tauri/windows/art/${piece}-${percent}.bmp`);
        expect(bmp.toString("latin1", 0, 2)).toBe("BM");
        // Bottom-up, 8 bits a pixel, uncompressed: what LoadImage reads everywhere.
        expect([bmp.readInt32LE(22) > 0, bmp.readUInt16LE(28), bmp.readUInt32LE(30)]).toEqual([true, 8, 0]);
      }
    }
  });

  it("carries the font its words are set in, with its licence", () => {
    const fonts = [...ui.matchAll(/\\fonts\\([\w-]+\.ttf)"/g)].map((m) => m[1]);
    expect(fonts).toEqual(["Inter-Regular.ttf"]);
    for (const font of fonts) expect(existsSync(`${root}/src-tauri/windows/fonts/${font}`)).toBe(true);
    expect(text("src-tauri/windows/fonts/OFL.txt")).toContain("SIL Open Font License");
  });
});
