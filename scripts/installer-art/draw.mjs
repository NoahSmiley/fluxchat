// The installer art, each piece made for the one window it sits in:
//
//   - the Mac disk image's background, in athion.me's patent-drawing language (white hairlines on
//     black, with the line kinds, alphas, mono numerals and spaced "FIG." labels of the site's
//     plotter, athion repo src/components/door/plotter.ts): the install itself as FIG. 1, between
//     the two icons Finder draws (Flux at 170, 176 and Applications at 490, 176, 660 x 400 window);
//   - the Windows installer, "Level line": athion.me's two-tone headline on each page, and the
//     Athion mark at the start of one level line across the window. The line runs on from the
//     mark's own foot; on the installing page it is the progress bar, so the mark's tail is drawn
//     to end exactly where the bar begins, on the bar's rows, in the bar's colour.
//
// build.mjs rasterizes every piece at every scale.

// Line kinds, as the site's plotter draws them: [alpha, width in px at 100%].
// o outline, d detail, f fine, m measure or leader, c center line (dash-dot), p phantom.
const STYLE = { o: [0.85, 1], d: [0.55, 0.75], f: [0.4, 0.6], m: [0.38, 0.6], c: [0.3, 0.6], p: [0.5, 0.75] };
const DASH = { c: "14 4 2 4", p: "9 3 2 3 2 3" };
const n = (v) => Math.round(v * 100) / 100;

class Sheet {
  constructor() { this.out = []; }
  attrs(kind, x = {}) {
    const [a, w] = STYLE[kind];
    const dash = x.dash ?? DASH[kind];
    return `stroke="rgba(255,255,255,${x.alpha ?? a})" stroke-width="${x.width ?? w}" fill="none" stroke-linecap="round" stroke-linejoin="round"${dash ? ` stroke-dasharray="${dash}"` : ""}`;
  }
  poly(pts, kind, x = {}) {
    const d = pts.map((p, i) => `${i ? "L" : "M"}${n(p[0])},${n(p[1])}`).join("") + (x.close ? "Z" : "");
    this.out.push(`<path d="${d}" ${this.attrs(kind, x)}/>`);
  }
  path(d, kind, x = {}) { this.out.push(`<path d="${d}" ${this.attrs(kind, x)}/>`); }
  circle(cx, cy, r, kind) { this.out.push(`<circle cx="${n(cx)}" cy="${n(cy)}" r="${n(r)}" ${this.attrs(kind)}/>`); }
  fill(d, alpha = 1) { this.out.push(`<path d="${d}" fill="rgba(255,255,255,${alpha})"/>`); }
  raw(s) { this.out.push(s); }
  text(x, y, s, o = {}) {
    const fam = o.mono ? "JB Mono" : "Inter";
    this.out.push(`<text xml:space="preserve" x="${n(x)}" y="${n(y)}" font-family="${fam}" font-size="${o.size ?? 13}" font-weight="${o.weight ?? 400}" text-anchor="${o.anchor ?? "start"}" fill="rgba(255,255,255,${o.alpha ?? 0.82})">${s}</text>`);
  }
  // Two tones in one line, as athion.me's door line: the first run white, the rest at half.
  twoTone(x, y, a, b, size) {
    this.out.push(`<text x="${n(x)}" y="${n(y)}" font-family="Inter" font-size="${size}" font-weight="500" letter-spacing="${n(-0.01 * size)}"><tspan fill="rgba(255,255,255,0.92)">${a}</tspan><tspan fill="rgba(255,255,255,0.5)">${b}</tspan></text>`);
  }
  // A reference numeral on a curved leader, as the site's plotter draws them.
  callout(a, d, label) {
    const e = [a[0] + d[0], a[1] + d[1]], m = [a[0] + d[0] * 0.15, a[1] + d[1] * 0.85];
    this.path(`M${n(a[0])},${n(a[1])} Q${n(m[0])},${n(m[1])} ${n(e[0])},${n(e[1])}`, "m");
    const left = d[0] < 0;
    this.text(left ? e[0] - 6 : e[0] + 6, e[1] + 4, label, { mono: true, size: 12, alpha: 0.75, anchor: left ? "end" : "start" });
  }
  // "FIG. 1", spaced out as on the site.
  fig(x, y, num, anchor = "start") {
    this.text(x, y, `FIG. ${num}`.split("").join(" "), { mono: true, size: 11, alpha: 0.5, anchor });
  }
  // A dimension: the span with end ticks and its figure above it.
  dim(p, q, label) {
    this.poly([p, q], "m");
    for (const c of [p, q]) this.poly([[c[0] - 3.2, c[1] + 3.2], [c[0] + 3.2, c[1] - 3.2]], "m");
    this.text((p[0] + q[0]) / 2, (p[1] + q[1]) / 2 - 6, label, { mono: true, size: 10.5, alpha: 0.6, anchor: "middle" });
  }
  svg(w, h) {
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="${w}" height="${h}" fill="#000"/>${this.out.join("")}</svg>`;
  }
}

// The Athion mark (athion repo, src/components/brand/mark.tsx) on its 56 x 35 grid: one line that
// rises steeply over a round top, falls away and runs on as a level line. Top left at (x, y).
function athionMark(s, x, y, width, alpha) {
  const k = width / 56;
  s.raw(`<g transform="translate(${n(x + k)},${n(y + 0.5 * k)}) scale(${n(k * 1000) / 1000})">` +
    `<path d="M1.07,34.86 L4.8,6.47 A5.6,5.6 0 0 1 15.07,4.19 L32.5,31.54 Q34,33.9 36.8,33.9 L55.4,33.9" stroke="rgba(255,255,255,${alpha})" stroke-width="3" fill="none" stroke-linejoin="round"/>` +
    `<path d="M-0.42,34.25 L-0.52,35 L2.51,35 L2.56,34.65Z" fill="rgba(255,255,255,${alpha})"/></g>`);
}

// ---------------------------------------------------------------- The Mac disk image

export const DMG = { w: 660, h: 400, app: [170, 176], apps: [490, 176] };

// FIG. 1: the real icons are the parts (Flux 10, Applications 12) and the path Flux takes between
// them is drawn (14), ending in the right-angled head of Flux's own arrows. Finder writes the icon
// names in black over a background picture, so they vanish on black: the sentence names both, and
// nothing is drawn where the hidden names sit (the black text would cut it). The window's title bar
// takes the top 32 pt of the 400, so the bottom strip stays empty.
export function dmgBackground() {
  const s = new Sheet();
  const [ax, ay] = DMG.app, [bx, by] = DMG.apps;
  athionMark(s, 24, 22, 28, 0.9);
  const p0 = [ax + 64, ay - 26], p2 = [bx - 72, by - 26], p1 = [(p0[0] + p2[0]) / 2, ay - 116];
  s.path(`M${n(p0[0])},${n(p0[1])} Q${n(p1[0])},${n(p1[1])} ${n(p2[0])},${n(p2[1])}`, "d", { width: 1 });
  const L = 7, t = [p2[0] + 1.2, p2[1] + 1.2];
  s.fill(`M${n(t[0])},${n(t[1])} L${n(t[0] - L)},${n(t[1])} L${n(t[0])},${n(t[1] - L)}Z`, 0.7);
  s.poly([[p0[0] - 3.5, p0[1] - 3.5], [p0[0] + 3.5, p0[1] + 3.5]], "m");
  s.callout([ax - 40, ay - 44], [-30, -42], "10");
  s.callout([bx + 50, by - 40], [30, -44], "12");
  const u = 0.3, q = [(1 - u) ** 2 * p0[0] + 2 * (1 - u) * u * p1[0] + u * u * p2[0], (1 - u) ** 2 * p0[1] + 2 * (1 - u) * u * p1[1] + u * u * p2[1]];
  s.callout(q, [-22, -36], "14");
  s.fig((ax + bx) / 2, ay + 82, 1, "middle");
  s.twoTone(24, 338, "To install,", " drag Flux into Applications.", 14);
  return s.svg(DMG.w, DMG.h);
}

// ---------------------------------------------------------------- The Windows installer: Level line

// The NSIS window's client is 497 x 361 at 100%. src-tauri/windows/flux-ui.nsh lays it out in these
// pixels and takes each value v to (v * percent + 50) / 100 at a scale, as px() does here, so the
// bitmaps and the controls land on the same device pixels.
export const SCALES = [100, 125, 150, 200];
export const PAGE = { w: 497, h: 314 };
export const px = (v, percent) => Math.floor((v * percent + 50) / 100);

// The level line: its top row, where it starts (the mark's tail ends there and the bar begins) and
// where it ends. Its weight is a whole number of device pixels at each scale, so its edges fall on
// pixel rows: the mark's tail, the progress bar and the track are the very same rows.
export const LINE = { x: 58, end: 473, y: 270 };
export const WEIGHT = { 100: 2, 125: 2, 150: 3, 200: 4 };
// Its greys: the mark and the filled bar (and the finished page's whole line), and the track.
export const BRIGHT = 0xf2;
export const TRACK = 0x38;
// Where the mark's bitmap and each headline's bitmap sit, top left, in 100% pixels. The mark's
// bitmap ends at LINE.x.
export const MARK = { x: 20, y: 246 };
export const HEAD = { x: 22, y: 18 };

// Each page's headline, as athion.me's door line: the first run white, the rest at half.
export const HEADLINES = {
  welcome: ["Flux", "Group chat with voice rooms, screen sharing and music you listen to together."],
  installing: ["Installing Flux", "This takes a few seconds."],
  updating: ["Updating Flux", "Flux opens again when it’s done."],
  finish: ["Flux is installed", ""],
  uninstall: ["Uninstall Flux", "Removes the app from this PC. Your account and messages stay on the server."],
  uninstalling: ["Uninstalling Flux", "This takes a few seconds."],
};

// A headline as HTML in 100% CSS pixels: a 449 px column at 24, 22; Inter Medium 26/31, -0.028em.
export function headline(name) {
  const [a, b] = HEADLINES[name];
  return `<div style="position:absolute;left:24px;top:22px;width:449px;font-family:Inter;font-size:26px;line-height:31px;font-weight:500;letter-spacing:-0.028em;color:rgba(255,255,255,0.5)"><span style="display:block;color:#fff">${a}</span>${b}</div>`;
}

// The mark on the page, in device pixels at `percent`: 34 px wide at 100%, drawn with a stroke of
// exactly WEIGHT pixels (the shape scales, the stroke stays whole), its level tail ending with a
// square end at LINE.x and centred on the line's rows. The page is black; the mark is BRIGHT.
export function mark(percent) {
  const w = px(PAGE.w, percent), h = px(PAGE.h, percent), t = WEIGHT[percent];
  const k = (34 * percent) / 100 / 56;
  const tx = px(LINE.x, percent) - 55.4 * k, ty = px(LINE.y, percent) + t / 2 - 33.9 * k;
  const c = `rgb(${BRIGHT},${BRIGHT},${BRIGHT})`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="${w}" height="${h}" fill="#000"/>` +
    `<g transform="translate(${tx},${ty}) scale(${k})">` +
    `<path d="M1.07,34.86 L4.8,6.47 A5.6,5.6 0 0 1 15.07,4.19 L32.5,31.54 Q34,33.9 36.8,33.9 L55.4,33.9" stroke="${c}" stroke-width="${t / k}" fill="none" stroke-linejoin="round"/>` +
    `<path d="M-0.42,34.25 L-0.52,35 L2.51,35 L2.56,34.65Z" fill="${c}"/></g></svg>`;
}
