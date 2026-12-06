//! Screen-like moving content for the macOS encoder probe ([`crate::mac::encoder_caps`]): a
//! scrolling document with text-like glyph rows and pictures, a panning noise "video" and a
//! moving block, drawn into NV12 planes, the same for a given frame number at a given size.

/// Screen-like moving content in NV12 (video range), the same for a given frame number at a
/// given size.
pub struct Renderer {
    width: u32,
    height: u32,
    /// A document twice the frame's height, scrolled through: luma and interleaved chroma.
    doc_y: Vec<u8>,
    doc_uv: Vec<u8>,
    /// Noise for the panning "video" box (luma only; its chroma is a fixed tint).
    noise: Vec<u8>,
    noise_w: usize,
    noise_h: usize,
}

/// Pixels scrolled per frame (even, so chroma rows stay aligned).
const SCROLL: u64 = 4;

struct Lcg(u64);
impl Lcg {
    fn next(&mut self) -> u32 {
        self.0 = self
            .0
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        (self.0 >> 33) as u32
    }
    fn below(&mut self, n: u32) -> u32 {
        self.next() % n.max(1)
    }
}

impl Renderer {
    pub fn new(width: u32, height: u32) -> Renderer {
        let (w, h) = ((width & !1) as usize, (height & !1) as usize);
        let dh = h * 2;
        let mut doc_y = vec![235u8; w * dh];
        let mut doc_uv = vec![128u8; w * dh / 2];
        let mut rng = Lcg(0x5eed_f1a5 ^ (w as u64) << 20 ^ h as u64);
        let scale = (h as f32 / 1080.0).max(0.25);
        let line_h = ((22.0 * scale) as usize).max(6);
        let glyph_h = (line_h * 6 / 10).max(3);
        let margin = w / 12;
        let mut yy = 0usize;
        while yy + line_h < dh {
            let r = rng.below(100);
            if r < 8 {
                // A picture: a colour gradient with a soft pattern, a few lines tall.
                let ph = line_h * (4 + rng.below(6) as usize);
                if yy + ph >= dh {
                    break;
                }
                let px0 = margin + rng.below((w / 3) as u32) as usize;
                let pw = (w / 4 + rng.below((w / 4) as u32) as usize).min(w - px0 - 1);
                let (cu, cv) = (rng.below(200) as i32 + 28, rng.below(200) as i32 + 28);
                for r in 0..ph {
                    let row = (yy + r) * w;
                    for c in 0..pw {
                        let v = 40
                            + ((c * 160 / pw.max(1)) + (r * 30 / ph)) as i32
                            + (((c / 3) ^ (r / 3)) & 7) as i32;
                        doc_y[row + px0 + c] = v.clamp(16, 235) as u8;
                    }
                    if r % 2 == 0 {
                        let crow = (yy + r) / 2 * w;
                        for c in (0..pw).step_by(2) {
                            let x = (px0 + c) & !1;
                            doc_uv[crow + x] =
                                (cu + (c * 40 / pw.max(1)) as i32).clamp(16, 240) as u8;
                            doc_uv[crow + x + 1] = (cv - (r * 40 / ph) as i32).clamp(16, 240) as u8;
                        }
                    }
                }
                yy += ph + line_h;
            } else if r < 14 {
                yy += line_h; // paragraph gap
            } else {
                // A line of text: words of glyph-like strokes.
                let mut x = margin + if r < 30 { line_h * 2 } else { 0 };
                let end = w - margin - rng.below((w / 4) as u32) as usize;
                let colored = rng.below(10) == 0;
                while x + 8 < end {
                    let word = 2 + rng.below(9) as usize;
                    for _ in 0..word {
                        let gw = ((6.0 * scale) as usize).max(2)
                            + rng.below(((5.0 * scale) as u32).max(1)) as usize;
                        if x + gw >= end {
                            break;
                        }
                        let top = yy + (line_h - glyph_h) / 2 + rng.below(2) as usize;
                        let tall = if rng.below(4) == 0 { glyph_h / 3 } else { 0 };
                        let stroke = ((1.6 * scale) as usize).max(1);
                        for r in 0..glyph_h + tall {
                            let row = (top + r - tall.min(top)) * w;
                            let edge = r < stroke || r + stroke >= glyph_h + tall;
                            for c in 0..gw {
                                if edge || c < stroke || c + stroke >= gw || (r == glyph_h / 2) {
                                    doc_y[row + x + c] = if colored { 90 } else { 30 };
                                }
                            }
                            if colored && r % 2 == 0 {
                                let crow = (top + r - tall.min(top)) / 2 * w;
                                for c in (0..gw).step_by(2) {
                                    let xx = (x + c) & !1;
                                    doc_uv[crow + xx] = 200;
                                    doc_uv[crow + xx + 1] = 90;
                                }
                            }
                        }
                        x += gw + stroke;
                    }
                    x += line_h / 2;
                }
                yy += line_h;
            }
        }
        let (noise_w, noise_h) = (w / 3 * 2 + 64, h / 3 * 2 + 64);
        let mut noise = vec![0u8; noise_w * noise_h];
        let mut nrng = Lcg(0xabcdef);
        // Video-like: smooth blobs (random values on a 24 px grid, interpolated) with a little
        // grain on top, so the box costs what natural video costs to encode.
        let grid = 24usize;
        let (gw, gh) = (noise_w / grid + 2, noise_h / grid + 2);
        let g: Vec<i32> = (0..gw * gh).map(|_| 30 + nrng.below(190) as i32).collect();
        for r in 0..noise_h {
            let (gy, fy) = (r / grid, (r % grid) as i32);
            for c in 0..noise_w {
                let (gx, fx) = (c / grid, (c % grid) as i32);
                let at = |x: usize, y: usize| g[y * gw + x];
                let top = at(gx, gy) * (grid as i32 - fx) + at(gx + 1, gy) * fx;
                let bottom = at(gx, gy + 1) * (grid as i32 - fx) + at(gx + 1, gy + 1) * fx;
                let v = (top * (grid as i32 - fy) + bottom * fy) / (grid * grid) as i32;
                let grain = nrng.below(9) as i32 - 4;
                noise[r * noise_w + c] = (v + grain).clamp(16, 235) as u8;
            }
        }
        Renderer {
            width: w as u32,
            height: h as u32,
            doc_y,
            doc_uv,
            noise,
            noise_w,
            noise_h,
        }
    }

    /// The panning box: where it is and which part of the noise it shows on frame `n`.
    fn video_box(&self, n: u64) -> (usize, usize, usize, usize, usize, usize) {
        let (w, h) = (self.width as usize, self.height as usize);
        let (bw, bh) = ((w / 3) & !1, (h / 3) & !1);
        let (bx, by) = ((w - bw - w / 16) & !1, (h / 2) & !1);
        let ox = (n as usize * 5) % (self.noise_w - bw);
        let oy = (n as usize * 3) % (self.noise_h - bh);
        (bx, by, bw, bh, ox, oy)
    }

    fn sprite(&self, n: u64) -> (usize, usize, usize) {
        let (w, h) = (self.width as usize, self.height as usize);
        let size = (h / 8) & !1;
        let span = (w - size) as u64 * 2;
        let p = (n * (w as u64 / 240).max(2)) % span;
        let x = if p < span / 2 { p } else { span - p } as usize & !1;
        (x, (h / 4) & !1, size)
    }

    /// Draws frame `n` (without the stamp) into NV12 planes of this renderer's size.
    pub fn render_nv12(
        &mut self,
        n: u64,
        y: &mut [u8],
        y_stride: usize,
        uv: &mut [u8],
        uv_stride: usize,
    ) {
        let (w, h) = (self.width as usize, self.height as usize);
        let dh = h * 2;
        let s = (n * SCROLL) as usize % dh;
        for r in 0..h {
            let src = ((r + s) % dh) * w;
            y[r * y_stride..r * y_stride + w].copy_from_slice(&self.doc_y[src..src + w]);
        }
        for r in 0..h / 2 {
            let src = ((r + s / 2) % (dh / 2)) * w;
            uv[r * uv_stride..r * uv_stride + w].copy_from_slice(&self.doc_uv[src..src + w]);
        }
        let (bx, by, bw, bh, ox, oy) = self.video_box(n);
        for r in 0..bh {
            let src = (oy + r) * self.noise_w + ox;
            y[(by + r) * y_stride + bx..(by + r) * y_stride + bx + bw]
                .copy_from_slice(&self.noise[src..src + bw]);
        }
        for r in 0..bh / 2 {
            let row = (by / 2 + r) * uv_stride + bx;
            for c in (0..bw).step_by(2) {
                uv[row + c] = 110;
                uv[row + c + 1] = 150;
            }
        }
        let (sx, sy, size) = self.sprite(n);
        let shade = 60 + (n % 120) as u8;
        for r in 0..size {
            y[(sy + r) * y_stride + sx..(sy + r) * y_stride + sx + size].fill(shade);
        }
        for r in 0..size / 2 {
            let row = (sy / 2 + r) * uv_stride + sx;
            for c in (0..size).step_by(2) {
                uv[row + c] = 70;
                uv[row + c + 1] = 200;
            }
        }
    }
}
