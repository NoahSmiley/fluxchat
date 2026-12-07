// The installer art, drawn in athion.me's patent-drawing language: white hairlines on black,
// with the line kinds, alphas, mono numerals and spaced "FIG." labels of the site's plotter
// (athion repo, src/components/door/plotter.ts). Every piece is made for the one window it sits in:
//
//   - the Mac disk image's background: the install itself as FIG. 1, between the two icons
//     Finder draws (Flux at 170, 176 and Applications at 490, 176 in a 660 x 400 window);
//   - the Windows installer: the Flux mark drawn as a machined part, apart on the welcome page
//     (FIG. 1), closing up while it installs, assembled when done (FIG. 2), and in phantom lines
//     in the uninstaller (FIG. 3), with the Athion mark in the corner.
//
// Each export returns an SVG in 100% CSS pixels; build.mjs rasterizes it at every scale.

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

// ---------------------------------------------------------------- The Windows installer

// The NSIS window's client area at 100% (src-tauri/windows/flux-ui.nsh lays it out in the same
// pixels): the pages draw in its top 497 x 314, the buttons sit below. The art ships as two
// bitmaps per page: the mark in the top left corner and the figure on the right; MARK and FIGURE
// are where they sit, in 100% pixels, and every scale is cut from the same rectangles.
export const PAGE = { w: 497, h: 314 };
export const MARK = { x: 22, y: 20, w: 34, h: 22 };
export const FIGURE = { x: 260, y: 36, w: 224, h: 260 };
export const PAGES = ["welcome", "installing", "finish", "uninstall"];

const SQ = Math.SQRT1_2;
const FIG = { x: 368, y: 150, scale: 1.62 };

// u runs along the arrows' 45-degree axis toward the top right, v across it; units are the
// icon's own (src-tauri/icons/flux-icon.svg: ring radius 24, bore 14).
const frame = (u, v) => [FIG.x + (u * SQ + v * SQ) * FIG.scale, FIG.y + (-u * SQ + v * SQ) * FIG.scale];

// One arrow, `e` out along the axis: the shaft with its round end and the right-angled head.
function arrow(s, side, e, kind) {
  const p = (u, v) => frame(side * u, side * v);
  const u0 = 25.46 + e, u1 = 39.6 + e, ut = 45.25 + e, hw = 1.75, hh = 5.66;
  const a = p(u1, hw), b = p(u0, hw), c = p(u0, -hw), d = p(u1, -hw);
  const r = Math.hypot(b[0] - c[0], b[1] - c[1]) / 2;
  s.path(`M${n(a[0])},${n(a[1])} L${n(b[0])},${n(b[1])} A${n(r)},${n(r)} 0 0 1 ${n(c[0])},${n(c[1])} L${n(d[0])},${n(d[1])}`, kind);
  s.poly([p(u1, -hh), p(ut, 0), p(u1, hh)], kind, { close: true });
}

function fluxMark(s, e, o = {}) {
  const ext = 45.25 + e + 16;
  s.poly([frame(-ext, 0), frame(ext, 0)], "c");
  const c = frame(0, 0);
  s.circle(c[0], c[1], 24 * FIG.scale, o.phantom ? "p" : "o");
  s.circle(c[0], c[1], 14 * FIG.scale, o.phantom ? "p" : "d");
  arrow(s, 1, e, o.phantom ? "p" : "d");
  arrow(s, -1, e, o.phantom ? "p" : "d");
  if (o.dim) {
    const r = 24 * FIG.scale, y = FIG.y - r - 20;
    for (const x of [FIG.x - r, FIG.x + r]) s.poly([[x, FIG.y - 4], [x, y - 5]], "m");
    s.dim([FIG.x - r, y], [FIG.x + r, y], "48.0");
  }
}

// A whole page's art at 100%: build.mjs cuts the MARK and FIGURE rectangles out of it.
export function windowsPage(page) {
  const s = new Sheet();
  athionMark(s, 24, 22, 28, 0.9);
  if (page === "welcome" || page === "installing") {
    // Apart on the welcome page; closing up while it installs or updates.
    const e = page === "welcome" ? 16 : 7;
    fluxMark(s, e, { dim: page === "welcome" });
    // Which way the parts go: a small arrow beside each, toward the ring.
    for (const side of [1, -1]) {
      const a = frame(side * (45.25 + e - 2), side * 9), b = frame(side * (45.25 + e - 14), side * 9);
      s.poly([a, b], "m");
      const dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy), ux = dx / l, uy = dy / l;
      s.poly([[b[0] - ux * 4 - uy * 2.4, b[1] - uy * 4 + ux * 2.4], b, [b[0] - ux * 4 + uy * 2.4, b[1] - uy * 4 - ux * 2.4]], "m");
    }
    s.callout(frame(-17, 17), [34, 40], "10");
    s.callout(frame(45.25 + e - 3, -3), [24, -30], "12");
    s.callout(frame(-(25.46 + e + 4), -1.75), [-26, -34], "14");
    s.fig(FIG.x, 286, 1, "middle");
  } else if (page === "finish") {
    fluxMark(s, 0, { dim: true });
    s.callout(frame(-17, 17), [34, 40], "20");
    s.fig(FIG.x, 286, 2, "middle");
  } else if (page === "uninstall") {
    fluxMark(s, 0, { phantom: true });
    s.callout(frame(-17, 17), [34, 40], "30");
    s.fig(FIG.x, 286, 3, "middle");
  }
  return s.svg(PAGE.w, PAGE.h);
}
