// Rasterizes the installer art (draw.mjs) and writes what the bundles carry:
//
//   src-tauri/dmg/background.tiff                  the disk image's background: one TIFF holding
//                                                  the 1x and 2x pictures, so Retina gets the 2x
//   src-tauri/windows/art/<piece>-<percent>.bmp    the Windows installer's bitmaps at 100, 125,
//                                                  150 and 200%: the mark, and each page's figure
//
// The Windows bitmaps are 4-bit grey (sixteen steps of white on black, which is all the art is) and
// uncompressed, the format LoadImage reads everywhere; the installer picks one scale at run time.
//
//   node scripts/installer-art/build.mjs
//
// Needs macOS (tiffutil), playwright-core with its Chromium (npm i --no-save playwright-core;
// npx playwright-core install chromium), and JetBrains Mono for the numerals: a TTF found under
// ~/Library/Fonts or /Library/Fonts, or named by INSTALLER_ART_MONO.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { DMG, FIGURE, MARK, PAGE, PAGES, dmgBackground, windowsPage } from "./draw.mjs";

const root = new URL("../..", import.meta.url).pathname;
const SCALES = [100, 125, 150, 200];

function monoFont() {
  if (process.env.INSTALLER_ART_MONO) return process.env.INSTALLER_ART_MONO;
  for (const dir of [join(homedir(), "Library/Fonts"), "/Library/Fonts"]) {
    const hit = existsSync(dir) && readdirSync(dir).find((f) => /^JetBrainsMono.*-Regular\.ttf$/.test(f));
    if (hit) return join(dir, hit);
  }
  throw new Error("JetBrains Mono not found: install it, or set INSTALLER_ART_MONO to its Regular TTF");
}

const b64 = (p) => readFileSync(p).toString("base64");
const FONTS = `@font-face{font-family:"Inter";src:url(data:font/woff2;base64,${b64(join(root, "node_modules/@fontsource-variable/inter/files/inter-latin-opsz-normal.woff2"))}) format("woff2");font-weight:100 900}
@font-face{font-family:"JB Mono";src:url(data:font/ttf;base64,${b64(monoFont())}) format("truetype")}`;
const page = (svg) => `<!doctype html><html><head><style>${FONTS}html,body{margin:0;background:#000}svg{display:block}text{font-feature-settings:"tnum" 1}</style></head><body>${svg}</body></html>`;

// A 4-bit, sixteen-grey, bottom-up, uncompressed BMP of `gray` (one byte per pixel, w x h).
function bmp4(gray, w, h) {
  const stride = Math.ceil(w / 2 / 4) * 4, palette = 16 * 4, offset = 14 + 40 + palette, size = offset + stride * h;
  const b = Buffer.alloc(size);
  b.write("BM", 0, "ascii");
  b.writeUInt32LE(size, 2);
  b.writeUInt32LE(offset, 10);
  b.writeUInt32LE(40, 14);
  b.writeInt32LE(w, 18);
  b.writeInt32LE(h, 22);
  b.writeUInt16LE(1, 26);
  b.writeUInt16LE(4, 28);
  b.writeUInt32LE(0, 30);
  b.writeUInt32LE(stride * h, 34);
  b.writeInt32LE(2835, 38);
  b.writeInt32LE(2835, 42);
  b.writeUInt32LE(16, 46);
  b.writeUInt32LE(16, 50);
  for (let i = 0; i < 16; i++) b.writeUInt32LE((i * 17) * 0x010101, 54 + i * 4);
  for (let y = 0; y < h; y++) {
    const row = offset + (h - 1 - y) * stride;
    for (let x = 0; x < w; x++) {
      const level = Math.round(gray[y * w + x] / 17);
      b[row + (x >> 1)] |= x & 1 ? level : level << 4;
    }
  }
  return b;
}

// Playwright's own Chromium if it has one, else the newest headless shell in its cache.
function chromiumPath() {
  const cache = join(homedir(), "Library/Caches/ms-playwright");
  const shells = existsSync(cache) ? readdirSync(cache).filter((d) => d.startsWith("chromium_headless_shell-")).sort() : [];
  const exe = shells.length ? join(cache, shells.at(-1), "chrome-headless-shell-mac-arm64/chrome-headless-shell") : "";
  return existsSync(exe) ? exe : undefined;
}

const browser = await chromium.launch({ executablePath: chromiumPath(), args: ["--force-color-profile=srgb", "--font-render-hinting=none"] });
const work = mkdtempSync(join(tmpdir(), "installer-art-"));
try {
  // The disk image: 1x and 2x pictures, joined into one TIFF.
  for (const scale of [1, 2]) {
    const ctx = await browser.newContext({ viewport: { width: DMG.w, height: DMG.h }, deviceScaleFactor: scale });
    const tab = await ctx.newPage();
    await tab.setContent(page(dmgBackground()));
    await tab.evaluate(() => document.fonts.ready);
    await tab.screenshot({ path: join(work, `dmg@${scale}x.png`), clip: { x: 0, y: 0, width: DMG.w, height: DMG.h } });
    await ctx.close();
  }
  execFileSync("tiffutil", ["-cathidpicheck", join(work, "dmg@1x.png"), join(work, "dmg@2x.png"), "-out", join(root, "src-tauri/dmg/background.tiff")], { stdio: "ignore" });

  // Windows: each page rendered whole at each scale, then the mark and the figure cut out of it.
  for (const percent of SCALES) {
    const s = percent / 100;
    const ctx = await browser.newContext({ viewport: { width: PAGE.w, height: PAGE.h }, deviceScaleFactor: s });
    const tab = await ctx.newPage();
    for (const name of PAGES) {
      await tab.setContent(page(windowsPage(name)));
      await tab.evaluate(() => document.fonts.ready);
      const png = (await tab.screenshot({ clip: { x: 0, y: 0, width: PAGE.w, height: PAGE.h } })).toString("base64");
      const cuts = [["figure", FIGURE], ...(name === "welcome" ? [["mark", MARK]] : [])];
      for (const [piece, r] of cuts) {
        const rect = { x: Math.round(r.x * s), y: Math.round(r.y * s), w: Math.round(r.w * s), h: Math.round(r.h * s) };
        const gray = await tab.evaluate(async ({ png, rect }) => {
          const img = new Image();
          img.src = `data:image/png;base64,${png}`;
          await img.decode();
          const c = document.createElement("canvas");
          c.width = rect.w; c.height = rect.h;
          const g = c.getContext("2d");
          g.drawImage(img, rect.x, rect.y, rect.w, rect.h, 0, 0, rect.w, rect.h);
          const px = g.getImageData(0, 0, rect.w, rect.h).data;
          const out = new Uint8Array(rect.w * rect.h);
          for (let i = 0; i < out.length; i++) out[i] = Math.max(px[i * 4], px[i * 4 + 1], px[i * 4 + 2]);
          let s = "";
          for (let i = 0; i < out.length; i += 0x8000) s += String.fromCharCode(...out.subarray(i, i + 0x8000));
          return btoa(s);
        }, { png, rect });
        const file = piece === "mark" ? `mark-${percent}.bmp` : `${name}-${percent}.bmp`;
        writeFileSync(join(root, "src-tauri/windows/art", file), bmp4(Buffer.from(gray, "base64"), rect.w, rect.h));
      }
    }
    await ctx.close();
  }
  console.log("wrote src-tauri/dmg/background.tiff and src-tauri/windows/art/*.bmp");
} finally {
  await browser.close();
  rmSync(work, { recursive: true, force: true });
}
