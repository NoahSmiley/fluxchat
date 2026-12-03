//! A GPU-free test source for the latency and frame-loss harness (docs/STREAMING.md,
//! "Measured, not assumed"): frames that carry their own frame number and capture time in a
//! pattern the receiving side can read back from decoded pixels.
//!
//! * [`Renderer`] draws moving, screen-like content (a scrolling document with text-like
//!   glyph rows and pictures, a panning noise "video", a moving block) into NV12 planes,
//!   deterministically per frame number, so a receiver can compare what it decoded with the
//!   exact source ([`Renderer::render_luma`]).
//! * [`stamp`] writes and reads the frame number and capture time as large black and white
//!   blocks in a band across the top, robust to compression and scaling.
//! * [`start`] (macOS) runs it as a capture source: IOSurface-backed NV12 frames at any
//!   size and rate (2560x1440 at 120 fps and up), plus optional stereo test audio.

/// Microseconds since the Unix epoch: the stamp clock, shared with a viewer on the same
/// machine (`performance.timeOrigin + performance.now()` in a browser).
pub fn wall_us() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_micros() as u64)
        .unwrap_or(0)
}

/// The stamp: 84 cells in two rows of 42 across the top of the frame.
///
/// Cells, in reading order (row 0 left to right, then row 1): `1 0` (sync), the frame number
/// (32 bits, most significant first), the capture time (microseconds since the Unix epoch
/// modulo 2^40, most significant first), CRC-8 (polynomial 0x07) over the 72 data bits packed
/// into 9 bytes, `0 1` (sync). A one is white (luma 235), a zero black (luma 16); chroma is
/// neutral. Cell `col` spans columns `col * width / 42` to `(col + 1) * width / 42` and row
/// `row` lines `row * height / 27` to `(row + 1) * height / 27` (integer division of the
/// products), so the layout scales with the frame to any size; a reader averages the middle
/// half of each cell.
pub mod stamp {
    pub const COLS: u32 = 42;
    pub const ROWS: u32 = 2;
    pub const CELLS: usize = (COLS * ROWS) as usize;
    pub const TIME_BITS: u32 = 40;
    pub const WHITE: u8 = 235;
    pub const BLACK: u8 = 16;

    /// Columns `[x0, x1)` of cell `col` in a frame `width` wide.
    pub fn cell_x(width: u32, col: u32) -> (usize, usize) {
        let x = |c: u32| (c as u64 * width as u64 / COLS as u64) as usize;
        (x(col), x(col + 1))
    }

    /// Lines `[y0, y1)` of stamp row `row` in a frame `height` tall.
    pub fn cell_y(height: u32, row: u32) -> (usize, usize) {
        let y = |r: u32| (r as u64 * height as u64 / 27) as usize;
        (y(row), y(row + 1))
    }

    /// The band the stamp covers (from the top): its height in lines.
    pub fn band_height(_width: u32, height: u32) -> u32 {
        cell_y(height, ROWS - 1).1 as u32
    }

    pub fn crc8(bytes: &[u8]) -> u8 {
        let mut crc = 0u8;
        for b in bytes {
            crc ^= b;
            for _ in 0..8 {
                crc = if crc & 0x80 != 0 {
                    (crc << 1) ^ 0x07
                } else {
                    crc << 1
                };
            }
        }
        crc
    }

    pub fn bits(frame: u32, time_us: u64) -> [bool; CELLS] {
        let time = time_us & ((1u64 << TIME_BITS) - 1);
        let data: u128 = ((frame as u128) << TIME_BITS) | time as u128; // 72 bits
        let bytes: Vec<u8> = (0..9).rev().map(|i| (data >> (i * 8)) as u8).collect();
        let crc = crc8(&bytes);
        let mut out = [false; CELLS];
        out[0] = true;
        for i in 0..72 {
            out[2 + i] = (data >> (71 - i)) & 1 == 1;
        }
        for i in 0..8 {
            out[74 + i] = (crc >> (7 - i)) & 1 == 1;
        }
        out[83] = true;
        out
    }

    pub fn decode(cells: &[bool; CELLS]) -> Option<(u32, u64)> {
        if !cells[0] || cells[1] || cells[82] || !cells[83] {
            return None;
        }
        let mut data: u128 = 0;
        for c in &cells[2..74] {
            data = (data << 1) | *c as u128;
        }
        let mut crc = 0u8;
        for c in &cells[74..82] {
            crc = (crc << 1) | *c as u8;
        }
        let bytes: Vec<u8> = (0..9).rev().map(|i| (data >> (i * 8)) as u8).collect();
        if crc8(&bytes) != crc {
            return None;
        }
        Some((
            (data >> TIME_BITS) as u32,
            (data as u64) & ((1u64 << TIME_BITS) - 1),
        ))
    }

    /// Writes the stamp into a luma plane (and makes the band's chroma neutral when given).
    pub fn write(
        y: &mut [u8],
        y_stride: usize,
        uv: Option<(&mut [u8], usize)>,
        width: u32,
        height: u32,
        frame: u32,
        time_us: u64,
    ) {
        let b = bits(frame, time_us);
        for row in 0..ROWS {
            let (y0, y1) = cell_y(height, row);
            for line in y0..y1 {
                let line = line * y_stride;
                for col in 0..COLS {
                    let v = if b[(row * COLS + col) as usize] {
                        WHITE
                    } else {
                        BLACK
                    };
                    let (x0, x1) = cell_x(width, col);
                    y[line + x0..line + x1].fill(v);
                }
            }
        }
        if let Some((uv, uv_stride)) = uv {
            let rows = (band_height(width, height) as usize).div_ceil(2);
            let w = (width as usize).div_ceil(2) * 2;
            for r in 0..rows {
                uv[r * uv_stride..r * uv_stride + w].fill(128);
            }
        }
    }

    /// Reads a stamp back from a luma plane (any size the frame was scaled to).
    pub fn read(y: &[u8], y_stride: usize, width: u32, height: u32) -> Option<(u32, u64)> {
        let mut cells = [false; CELLS];
        for row in 0..ROWS {
            let (y0, y1) = cell_y(height, row);
            let (sy0, sy1) = (y0 + (y1 - y0) / 4, y1 - (y1 - y0) / 4);
            for col in 0..COLS {
                let (x0, x1) = cell_x(width, col);
                let (sx0, sx1) = (x0 + (x1 - x0) / 4, x1 - (x1 - x0) / 4);
                let (mut sum, mut n) = (0u32, 0u32);
                for line in sy0..sy1.max(sy0 + 1) {
                    let start = line * y_stride + sx0;
                    let end = line * y_stride + sx1.max(sx0 + 1);
                    let px = y.get(start..end)?;
                    sum += px.iter().map(|v| *v as u32).sum::<u32>();
                    n += px.len() as u32;
                }
                cells[(row * COLS + col) as usize] = sum / n.max(1) > 125;
            }
        }
        decode(&cells)
    }

    /// The capture time in full from its 40-bit stamp, given a clock reading taken after it.
    pub fn unwrap_time(stamp_us: u64, now_us: u64) -> u64 {
        let m = 1u64 << TIME_BITS;
        now_us - (now_us.wrapping_sub(stamp_us) % m)
    }
}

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

    pub fn size(&self) -> (u32, u32) {
        (self.width, self.height)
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

    /// Frame `n`'s luma as the source had it (stamp band excluded by the caller), for quality
    /// measurements: `width * height` bytes, no padding.
    pub fn render_luma(&mut self, n: u64) -> Vec<u8> {
        let (w, h) = (self.width as usize, self.height as usize);
        let mut y = vec![0u8; w * h];
        let mut uv = vec![0u8; w * h / 2];
        self.render_nv12(n, &mut y, w, &mut uv, w);
        y
    }
}

/// PSNR (dB) and SSIM of `got` against `want` (8-bit luma, same size, rows `width` apart),
/// over rows `from_row..height` (the stamp band above is left out). SSIM on 8x8 blocks with
/// the usual constants.
pub fn luma_quality(
    want: &[u8],
    got: &[u8],
    width: usize,
    height: usize,
    from_row: usize,
) -> (f64, f64) {
    let mut se = 0f64;
    let mut n = 0u64;
    for r in from_row..height {
        for c in 0..width {
            let d = want[r * width + c] as f64 - got[r * width + c] as f64;
            se += d * d;
            n += 1;
        }
    }
    let mse = se / n.max(1) as f64;
    let psnr = if mse <= 1e-10 {
        99.0
    } else {
        10.0 * (255.0f64 * 255.0 / mse).log10()
    };
    let (c1, c2) = ((0.01f64 * 255.0).powi(2), (0.03f64 * 255.0).powi(2));
    let mut ssim_sum = 0f64;
    let mut blocks = 0u64;
    let start = from_row.div_ceil(8) * 8;
    for by in (start..height.saturating_sub(7)).step_by(8) {
        for bx in (0..width.saturating_sub(7)).step_by(8) {
            let (mut sa, mut sb, mut saa, mut sbb, mut sab) = (0f64, 0f64, 0f64, 0f64, 0f64);
            for r in 0..8 {
                for c in 0..8 {
                    let a = want[(by + r) * width + bx + c] as f64;
                    let b = got[(by + r) * width + bx + c] as f64;
                    sa += a;
                    sb += b;
                    saa += a * a;
                    sbb += b * b;
                    sab += a * b;
                }
            }
            let k = 64.0;
            let (ma, mb) = (sa / k, sb / k);
            let (va, vb, cov) = (saa / k - ma * ma, sbb / k - mb * mb, sab / k - ma * mb);
            ssim_sum += ((2.0 * ma * mb + c1) * (2.0 * cov + c2))
                / ((ma * ma + mb * mb + c1) * (va + vb + c2));
            blocks += 1;
        }
    }
    (psnr, ssim_sum / blocks.max(1) as f64)
}

#[cfg(target_os = "macos")]
pub use mac_source::start;

#[cfg(target_os = "macos")]
mod mac_source {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    use super::{stamp, wall_us, Renderer};
    use crate::mac::Pool;
    use crate::{AudioChunk, AudioSink, Capturer, Frame, FrameSink, Result, StreamError};

    /// The synthetic source as a capturer: `width` x `height` NV12 IOSurfaces at `fps`,
    /// stamped (frame number from 0, capture time on the wall clock) just before delivery,
    /// on a dedicated thread; with `audio`, a 440/660 Hz stereo tone in 10 ms chunks.
    pub fn start(
        width: u32,
        height: u32,
        fps: u32,
        frames: FrameSink,
        audio: Option<AudioSink>,
    ) -> Result<Box<dyn Capturer>> {
        let (width, height) = (width & !1, height & !1);
        let pool = Pool::nv12(width, height, 8)?;
        let stop = Arc::new(AtomicBool::new(false));
        let s2 = stop.clone();
        let mut frames = frames;
        let video = std::thread::Builder::new()
            .name("flux-stream-synthetic".into())
            .spawn(move || {
                let mut renderer = Renderer::new(width, height);
                let period = Duration::from_secs_f64(1.0 / fps.max(1) as f64);
                let start = Instant::now();
                let mut n: u64 = 0;
                while !s2.load(Ordering::Relaxed) {
                    let due = start + period * n as u32;
                    let now = Instant::now();
                    if due > now {
                        std::thread::sleep(due - now);
                    }
                    let mut surface = match pool.get() {
                        Ok(s) => s,
                        Err(e) => {
                            log::warn!("synthetic source: {e}");
                            n += 1;
                            continue;
                        }
                    };
                    {
                        let mut m = surface.write();
                        let (y, ys) = m.plane_mut(0);
                        let (yp, ylen) = (y.as_mut_ptr(), y.len());
                        let (uv, uvs) = m.plane_mut(1);
                        // SAFETY: the luma and chroma planes of one locked buffer are disjoint.
                        let y = unsafe { std::slice::from_raw_parts_mut(yp, ylen) };
                        renderer.render_nv12(n, y, ys, uv, uvs);
                        stamp::write(y, ys, Some((uv, uvs)), width, height, n as u32, wall_us());
                    }
                    frames(Frame {
                        width,
                        height,
                        timestamp_us: crate::now_us(),
                        repeated: false,
                        surface,
                    });
                    n += 1;
                }
            })
            .map_err(|e| StreamError::Platform(e.to_string()))?;
        let audio_thread = audio.map(|mut sink| {
            let s3 = stop.clone();
            std::thread::Builder::new()
                .name("flux-stream-synthetic-audio".into())
                .spawn(move || {
                    let start = Instant::now();
                    let mut k: u64 = 0;
                    while !s3.load(Ordering::Relaxed) {
                        let due = start + Duration::from_millis(10 * k);
                        let now = Instant::now();
                        if due > now {
                            std::thread::sleep(due - now);
                        }
                        let mut samples = Vec::with_capacity(960);
                        for i in 0..480u64 {
                            let t = (k * 480 + i) as f32 / 48_000.0;
                            samples.push(0.2 * (std::f32::consts::TAU * 440.0 * t).sin());
                            samples.push(0.2 * (std::f32::consts::TAU * 660.0 * t).sin());
                        }
                        sink(AudioChunk {
                            timestamp_us: crate::now_us(),
                            samples,
                        });
                        k += 1;
                    }
                })
                .expect("spawn audio thread")
        });
        Ok(Box::new(Synthetic {
            stop,
            threads: [Some(video), audio_thread],
        }))
    }

    struct Synthetic {
        stop: Arc<AtomicBool>,
        threads: [Option<std::thread::JoinHandle<()>>; 2],
    }

    impl Capturer for Synthetic {
        fn stop(&mut self) {
            self.stop.store(true, Ordering::Relaxed);
            for t in self.threads.iter_mut() {
                if let Some(t) = t.take() {
                    let _ = t.join();
                }
            }
        }
    }

    impl Drop for Synthetic {
        fn drop(&mut self) {
            self.stop();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stamps_round_trip_at_any_size() {
        for (w, h) in [(2560u32, 1440u32), (1280, 720), (640, 360), (3456, 2234)] {
            let mut r = Renderer::new(w, h);
            let (w, h) = r.size();
            let mut y = vec![0u8; (w * h) as usize];
            let mut uv = vec![0u8; (w * h / 2) as usize];
            r.render_nv12(77, &mut y, w as usize, &mut uv, w as usize);
            let t = wall_us();
            stamp::write(
                &mut y,
                w as usize,
                Some((&mut uv, w as usize)),
                w,
                h,
                123_456,
                t,
            );
            let (f, s) = stamp::read(&y, w as usize, w, h).expect("stamp");
            assert_eq!(f, 123_456);
            assert_eq!(stamp::unwrap_time(s, t + 5_000), t);
        }
    }

    #[test]
    fn stamps_survive_scaling_to_any_rung() {
        let (w, h) = (3456u32, 2234u32);
        let mut y = vec![128u8; (w * h) as usize];
        stamp::write(&mut y, w as usize, None, w, h, 4242, 99_000);
        for (sw, sh) in [(2228u32, 1440u32), (1670, 1080), (1114, 720), (556, 360)] {
            // Box-ish downscale (nearest of each output pixel's centre).
            let mut out = vec![0u8; (sw * sh) as usize];
            for r in 0..sh {
                for c in 0..sw {
                    let sr = ((r as f64 + 0.5) * h as f64 / sh as f64) as u32;
                    let sc = ((c as f64 + 0.5) * w as f64 / sw as f64) as u32;
                    out[(r * sw + c) as usize] = y[(sr * w + sc) as usize];
                }
            }
            assert_eq!(
                stamp::read(&out, sw as usize, sw, sh),
                Some((4242, 99_000)),
                "{sw}x{sh}"
            );
        }
    }

    #[test]
    fn a_damaged_stamp_is_rejected() {
        let mut cells = stamp::bits(42, 1_000_000);
        assert_eq!(stamp::decode(&cells), Some((42, 1_000_000)));
        cells[10] = !cells[10];
        assert_eq!(stamp::decode(&cells), None);
    }

    #[test]
    fn content_moves_and_repeats_exactly() {
        let mut r = Renderer::new(640, 360);
        let a = r.render_luma(5);
        let b = r.render_luma(6);
        assert_ne!(a, b);
        assert_eq!(a, r.render_luma(5));
        let (psnr, ssim) = luma_quality(&a, &a, 640, 360, 0);
        assert!(psnr > 90.0 && (ssim - 1.0).abs() < 1e-9);
        let (psnr, _) = luma_quality(&a, &b, 640, 360, 0);
        assert!(psnr < 30.0);
    }
}
