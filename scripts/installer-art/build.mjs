// Rasterizes the installer art (draw.mjs) and writes what the bundles carry:
//
//   src-tauri/dmg/background.tiff                  the disk image's background: one TIFF holding
//                                                  the 1x and 2x pictures, so Retina gets the 2x
//   src-tauri/windows/art/mark-<percent>.bmp       the Windows installer's Athion mark, ending in
//                                                  the level line's first pixels, at 100, 125, 150
//                                                  and 200%
//   src-tauri/windows/art/head-<page>-<percent>.bmp each page's headline at the same scales
//
// The Windows bitmaps are 8-bit grey (the art is white and greys on black) and uncompressed, the
// format LoadImage reads everywhere; the installer picks one scale at run time. The mark is drawn
// straight in device pixels, and checked: its tail must end at the line's start on exactly the
// line's rows in the bar's grey, so the progress bar continues it without a seam.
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
import { BRIGHT, DMG, HEAD, HEADLINES, LINE, MARK, PAGE, SCALES, WEIGHT, dmgBackground, headline, mark, px } from "./draw.mjs";

const root = new URL("../..", import.meta.url).pathname;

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
const page = (body) => `<!doctype html><html><head><style>${FONTS}html,body{margin:0;background:#000}svg{display:block}text{font-feature-settings:"tnum" 1}</style></head><body>${body}</body></html>`;

// An 8-bit grey, bottom-up, uncompressed BMP of `gray` (one byte per pixel, w x h).
function bmp8(gray, w, h) {
  const stride = Math.ceil(w / 4) * 4, offset = 14 + 40 + 256 * 4, size = offset + stride * h;
  const b = Buffer.alloc(size);
  b.write("BM", 0, "ascii");
  b.writeUInt32LE(size, 2);
  b.writeUInt32LE(offset, 10);
  b.writeUInt32LE(40, 14);
  b.writeInt32LE(w, 18);
  b.writeInt32LE(h, 22);
  b.writeUInt16LE(1, 26);
  b.writeUInt16LE(8, 28);
  b.writeUInt32LE(0, 30);
  b.writeUInt32LE(stride * h, 34);
  b.writeInt32LE(2835, 38);
  b.writeInt32LE(2835, 42);
  b.writeUInt32LE(256, 46);
  b.writeUInt32LE(256, 50);
  for (let i = 0; i < 256; i++) b.writeUInt32LE(i * 0x010101, 54 + i * 4);
  for (let y = 0; y < h; y++) gray.copy(b, offset + (h - 1 - y) * stride, y * w, y * w + w);
  return b;
}

// The grey of every pixel of `rect` in a screenshot (a PNG), read back through a canvas.
async function grayOf(tab, png, rect) {
  const out = await tab.evaluate(async ({ png, rect }) => {
    const img = new Image();
    img.src = `data:image/png;base64,${png}`;
    await img.decode();
    const c = document.createElement("canvas");
    c.width = rect.w; c.height = rect.h;
    const g = c.getContext("2d");
    g.drawImage(img, rect.x, rect.y, rect.w, rect.h, 0, 0, rect.w, rect.h);
    const d = g.getImageData(0, 0, rect.w, rect.h).data;
    const o = new Uint8Array(rect.w * rect.h);
    for (let i = 0; i < o.length; i++) o[i] = Math.max(d[i * 4], d[i * 4 + 1], d[i * 4 + 2]);
    let s = "";
    for (let i = 0; i < o.length; i += 0x8000) s += String.fromCharCode(...o.subarray(i, i + 0x8000));
    return btoa(s);
  }, { png, rect });
  return Buffer.from(out, "base64");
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

  // Windows: the mark in device pixels at each scale, then each page's headline.
  const art = join(root, "src-tauri/windows/art");
  for (const percent of SCALES) {
    const w = px(PAGE.w, percent), h = px(PAGE.h, percent), t = WEIGHT[percent];
    const xs = px(LINE.x, percent), y0 = px(LINE.y, percent);
    let ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 1 });
    let tab = await ctx.newPage();
    await tab.setContent(page(mark(percent)));
    const shot = (await tab.screenshot({ clip: { x: 0, y: 0, width: w, height: h } })).toString("base64");
    const rect = { x: px(MARK.x, percent), y: px(MARK.y, percent), w: xs - px(MARK.x, percent), h: y0 + t + 1 - px(MARK.y, percent) };
    const g = await grayOf(tab, shot, rect);
    // The tail's last pixels: the line's rows in the bar's grey, black above and below.
    for (let x = rect.w - 8; x < rect.w; x++) {
      for (let y = y0 - 1; y <= y0 + t; y++) {
        const v = g[(y - rect.y) * rect.w + x], want = y >= y0 && y < y0 + t ? BRIGHT : 0;
        if (v !== want) throw new Error(`mark at ${percent}%: pixel ${x + rect.x},${y} is ${v}, not ${want}`);
      }
    }
    writeFileSync(join(art, `mark-${percent}.bmp`), bmp8(g, rect.w, rect.h));
    await ctx.close();

    ctx = await browser.newContext({ viewport: { width: PAGE.w, height: PAGE.h }, deviceScaleFactor: percent / 100 });
    tab = await ctx.newPage();
    for (const name of Object.keys(HEADLINES)) {
      await tab.setContent(page(headline(name)));
      await tab.evaluate(() => document.fonts.ready);
      const png = (await tab.screenshot({ clip: { x: 0, y: 0, width: PAGE.w, height: PAGE.h } })).toString("base64");
      const full = { x: px(HEAD.x, percent), y: px(HEAD.y, percent), w: px(453, percent), h: px(150, percent) };
      const all = await grayOf(tab, png, full);
      // Cut to the words' extent, with two pixels to spare.
      let right = 0, bottom = 0;
      for (let y = 0; y < full.h; y++) for (let x = 0; x < full.w; x++) if (all[y * full.w + x]) { right = Math.max(right, x); bottom = Math.max(bottom, y); }
      const cut = { ...full, w: Math.min(full.w, right + 3), h: Math.min(full.h, bottom + 3) };
      writeFileSync(join(art, `head-${name}-${percent}.bmp`), bmp8(await grayOf(tab, png, cut), cut.w, cut.h));
    }
    await ctx.close();
  }
  console.log("wrote src-tauri/dmg/background.tiff and src-tauri/windows/art/*.bmp");
} finally {
  await browser.close();
  rmSync(work, { recursive: true, force: true });
}
