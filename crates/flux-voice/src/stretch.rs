//! Per-source time-scale processing for playout (48 kHz mono).
//!
//! Remote audio reaches its playout ring in 10 ms blocks on libwebrtc's
//! clock, while the output device pulls on its own. The playout keeps each
//! ring at a target fill; this module does the three things that keep a
//! shortfall or an excess from being heard:
//!
//! * **Concealment.** When the ring runs dry the output continues with the
//!   last pitch period, repeated (its loop point crossfaded), held for
//!   10 ms and then faded out over 50 ms, instead of dropping to silence.
//!   When audio arrives again the concealment crossfades into it over
//!   2.5 ms. The repeated period adds that much buffer, which the next item
//!   takes back.
//! * **Removing time** (the ring holds too much): WSOLA. The splice point is
//!   the lag at which the coming audio best continues what was just played
//!   (normalized cross-correlation over a 10 ms window, searched 2.5-15 ms
//!   ahead, i.e. one pitch period), crossfaded over 2.5 ms. In quiet
//!   passages any lag will do and up to 20 ms goes at once. A splice that
//!   would not match is skipped and tried again on the next block, so
//!   corrections land in pauses and steady vowels.
//! * **Inserting time** (the ring runs low): the same search backwards, and
//!   one pitch period of what was just played is played again.
//!
//! Nothing here allocates after construction.

use rtrb::Consumer;

/// Shortest and longest splice: one pitch period of 400 Hz and 67 Hz.
pub const LAG_MIN: usize = 120;
pub const LAG_MAX: usize = 720;
/// Correlation window of the splice search (10 ms).
const WIN: usize = 480;
/// Crossfade of splices and of the return from concealment (2.5 ms).
const XFADE: usize = 120;
/// Most removed or inserted at once in a quiet passage (20 ms).
const QUIET_MAX: usize = 960;
/// Mean power under which a passage counts as quiet (-50 dBFS).
const QUIET_POWER: f32 = 1e-5;
/// Output history kept for the searches and for concealment.
const HIST: usize = 2048;
/// Concealment holds full level this long, then fades out over the next.
const CONCEAL_HOLD: usize = 480;
const CONCEAL_FADE: usize = 2400;
/// Normalized correlation a splice needs; a large excess held for long
/// accepts a weaker match.
const MATCH: f32 = 0.8;
const MATCH_URGENT: f32 = 0.5;
/// Longest block one call produces.
pub const MAX_BLOCK: usize = 4096;

/// What the playout asks of a source for the next pull.
#[derive(Clone, Copy, Debug, Default)]
pub struct Plan {
    /// Samples still to remove (the ring holds too much).
    pub remove: usize,
    /// Samples still to insert (the ring runs low).
    pub insert: usize,
    /// The excess has lasted: accept weaker matches.
    pub urgent: bool,
    /// Fill the ring needs before audio resumes after a concealment that
    /// faded out completely (a long stall).
    pub resume_fill: usize,
    /// Samples to drop at once with a crossfade, wherever the audio is (a
    /// backlog far too large to stretch away, after a device stall).
    pub flush: usize,
}

/// Counters, in samples (48 kHz) except `events`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct StretchStats {
    /// Times the ring ran dry.
    pub events: u64,
    /// Samples synthesized while it was dry.
    pub concealed: u64,
    pub removed: u64,
    pub inserted: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Mode {
    Normal,
    /// Replaying `rep[rep_pos..rep_len]` once (inserting time), then back
    /// to the ring, which continues exactly where the replayed part ended.
    Insert,
    /// The ring ran dry: looping `rep` with a fade.
    Conceal,
}

pub struct Stretcher {
    /// Output history; the newest sample is `hist[hist_len - 1]`.
    hist: Box<[f32]>,
    hist_len: usize,
    /// Search buffer for removals: history tail, then upcoming audio.
    look: Box<[f32]>,
    /// Decimated copies for the coarse search.
    dec: Box<[f32]>,
    /// The period replayed by an insertion or looped by a concealment.
    rep: Box<[f32]>,
    rep_len: usize,
    rep_pos: usize,
    conceal_age: usize,
    /// Upcoming samples read for a crossfade.
    tmp: Box<[f32]>,
    mode: Mode,
    pub stats: StretchStats,
}

impl Default for Stretcher {
    fn default() -> Self {
        Self::new()
    }
}

fn power(x: &[f32]) -> f32 {
    x.iter().map(|v| v * v).sum::<f32>() / x.len().max(1) as f32
}

/// Raised-cosine crossfade weight for step `i` of `n` (0 -> 1, exclusive).
fn fade_in(i: usize, n: usize) -> f32 {
    let t = (i + 1) as f32 / (n + 1) as f32;
    0.5 - 0.5 * (std::f32::consts::PI * t).cos()
}

/// Normalized cross-correlation of two equal-length windows.
fn ncc(a: &[f32], b: &[f32]) -> f32 {
    let (mut ab, mut aa, mut bb) = (0.0f32, 0.0f32, 0.0f32);
    for (&x, &y) in a.iter().zip(b) {
        ab += x * y;
        aa += x * x;
        bb += y * y;
    }
    if aa <= 1e-12 || bb <= 1e-12 {
        return 0.0;
    }
    ab / (aa * bb).sqrt()
}

/// Finds the lag in `lo..=hi` at which `buf[r ± lag ..][..w]` best matches
/// `buf[r..r + w]` (`forward`: `+`). A coarse pass on a 4x decimated copy,
/// then a fine pass around its best. Returns (lag, correlation). Backward
/// searches need `r >= hi` rounded up to a multiple of 4.
fn best_lag(
    buf: &[f32],
    r: usize,
    w: usize,
    lo: usize,
    hi: usize,
    forward: bool,
    dec: &mut [f32],
) -> (usize, f32) {
    const D: usize = 4;
    // Span touched by all candidates, starting on the decimation grid of
    // the reference window.
    let back = hi.div_ceil(D) * D;
    let (start, end) = if forward {
        (r, r + hi + w)
    } else {
        (r - back, r + w)
    };
    let n = ((end - start) / D).min(dec.len());
    for (k, d) in dec[..n].iter_mut().enumerate() {
        let s = start + k * D;
        *d = (buf[s] + buf[s + 1] + buf[s + 2] + buf[s + 3]) * 0.25;
    }
    let wd = w / D;
    let rd = (r - start) / D;
    let mut best = (lo, f32::MIN);
    for lag_d in lo.div_ceil(D)..=hi / D {
        let cand = if forward { rd + lag_d } else { rd - lag_d };
        if cand + wd > n {
            break;
        }
        let c = ncc(&dec[rd..rd + wd], &dec[cand..cand + wd]);
        if c > best.1 {
            best = (lag_d * D, c);
        }
    }
    let center = best.0;
    let mut fine = (center.clamp(lo, hi), f32::MIN);
    for lag in center.saturating_sub(D - 1).max(lo)..=(center + D - 1).min(hi) {
        let cand = if forward { r + lag } else { r - lag };
        let c = ncc(&buf[r..r + w], &buf[cand..cand + w]);
        if c > fine.1 {
            fine = (lag, c);
        }
    }
    fine
}

impl Stretcher {
    pub fn new() -> Self {
        Self {
            hist: vec![0.0; 2 * HIST].into_boxed_slice(),
            hist_len: 0,
            look: vec![0.0; WIN + QUIET_MAX.max(LAG_MAX) + MAX_BLOCK + WIN].into_boxed_slice(),
            dec: vec![0.0; (WIN + QUIET_MAX.max(LAG_MAX) + MAX_BLOCK + WIN) / 4 + 4]
                .into_boxed_slice(),
            rep: vec![0.0; QUIET_MAX.max(LAG_MAX)].into_boxed_slice(),
            rep_len: 0,
            rep_pos: 0,
            conceal_age: 0,
            tmp: vec![0.0; XFADE].into_boxed_slice(),
            mode: Mode::Normal,
            stats: StretchStats::default(),
        }
    }

    /// True while the output is synthesized (the ring ran dry).
    pub fn concealing(&self) -> bool {
        self.mode == Mode::Conceal
    }

    /// Forgets the history (a new stream starts).
    pub fn reset(&mut self) {
        self.hist_len = 0;
        self.mode = Mode::Normal;
        self.rep_len = 0;
        self.rep_pos = 0;
    }

    fn remember(&mut self, x: &[f32]) {
        if x.len() >= HIST {
            self.hist[..HIST].copy_from_slice(&x[x.len() - HIST..]);
            self.hist_len = HIST;
            return;
        }
        if self.hist_len + x.len() > self.hist.len() {
            let keep = HIST - x.len();
            let from = self.hist_len - keep.min(self.hist_len);
            self.hist.copy_within(from..self.hist_len, 0);
            self.hist_len -= from;
        }
        self.hist[self.hist_len..self.hist_len + x.len()].copy_from_slice(x);
        self.hist_len += x.len();
    }

    /// Writes `out.len()` samples (at most [`MAX_BLOCK`]) taken from `rx`,
    /// following `plan`, which it updates as removals and insertions land.
    pub fn pull(&mut self, rx: &mut Consumer<f32>, out: &mut [f32], plan: &mut Plan) {
        let n = out.len().min(MAX_BLOCK);
        let mut w = 0;
        while w < n {
            match self.mode {
                Mode::Conceal => w += self.conceal(rx, &mut out[w..n], plan),
                Mode::Insert => {
                    let k = (self.rep_len - self.rep_pos).min(n - w);
                    out[w..w + k].copy_from_slice(&self.rep[self.rep_pos..self.rep_pos + k]);
                    self.rep_pos += k;
                    if self.rep_pos == self.rep_len {
                        self.mode = Mode::Normal;
                    }
                    self.remember(&out[w..w + k]);
                    w += k;
                }
                Mode::Normal => {
                    if plan.flush > 0 {
                        if let Some(k) = self.flush(rx, &mut out[w..n], plan) {
                            self.remember(&out[w..w + k]);
                            w += k;
                            continue;
                        }
                    }
                    if plan.remove > 0 {
                        if let Some(k) = self.try_remove(rx, &mut out[w..n], plan) {
                            self.remember(&out[w..w + k]);
                            w += k;
                            continue;
                        }
                    }
                    if plan.insert > 0 && self.try_insert(plan) {
                        continue;
                    }
                    let want = n - w;
                    let k = read_into(rx, &mut out[w..w + want]);
                    self.remember(&out[w..w + k]);
                    w += k;
                    if k < want {
                        self.start_conceal();
                    }
                }
            }
        }
    }

    /// Drops `plan.flush` samples at once: the next samples fade out over
    /// 2.5 ms while the ones after the gap fade in. Writes all of `out`;
    /// `None` when the ring does not hold the gap and a block after it.
    fn flush(&mut self, rx: &mut Consumer<f32>, out: &mut [f32], plan: &mut Plan) -> Option<usize> {
        let want = out.len();
        let gap = plan.flush;
        if rx.slots() < gap + want {
            return None;
        }
        let xf = XFADE.min(want);
        read_into(rx, &mut self.tmp[..xf]);
        if gap > xf {
            if let Ok(chunk) = rx.read_chunk(gap - xf) {
                chunk.commit_all();
            }
        }
        read_into(rx, out);
        for (i, o) in out[..xf].iter_mut().enumerate() {
            let g = fade_in(i, xf);
            *o = self.tmp[i] * (1.0 - g) + *o * g;
        }
        plan.flush = 0;
        plan.remove = plan.remove.saturating_sub(gap);
        self.stats.removed += gap as u64;
        Some(want)
    }

    /// Removes time at the best splice point in the coming audio, writing
    /// all of `out`. `None` when the ring holds too little to search or no
    /// splice point matches (nothing consumed or written then).
    fn try_remove(
        &mut self,
        rx: &mut Consumer<f32>,
        out: &mut [f32],
        plan: &mut Plan,
    ) -> Option<usize> {
        let want = out.len();
        if self.hist_len < WIN {
            return None;
        }
        let avail = rx.slots();
        let hi = plan.remove.clamp(LAG_MIN, LAG_MAX);
        let peek = (want + QUIET_MAX.max(hi) + XFADE).min(avail);
        if peek <= want {
            return None;
        }
        // look = [last WIN played | next `peek` samples]
        let tail_from = self.hist_len - WIN;
        self.look[..WIN].copy_from_slice(&self.hist[tail_from..self.hist_len]);
        {
            let chunk = rx.read_chunk(peek).ok()?;
            let (a, b) = chunk.as_slices();
            self.look[WIN..WIN + a.len()].copy_from_slice(a);
            self.look[WIN + a.len()..WIN + peek].copy_from_slice(b);
            // Dropped without commit: nothing consumed yet.
        }
        let x = WIN; // index of the next sample in `look`
        let quiet_span = (want + QUIET_MAX.min(plan.remove) + XFADE).min(peek);
        let quiet = power(&self.look[..x + quiet_span]) < QUIET_POWER;
        let lag = if quiet {
            plan.remove.min(QUIET_MAX).min(peek - want).max(1)
        } else {
            if peek < want + hi {
                return None;
            }
            // Where does the coming audio best continue what was played?
            let (lag, c) = best_lag(&self.look, 0, WIN, LAG_MIN, hi, true, &mut self.dec);
            let need = if plan.urgent { MATCH_URGENT } else { MATCH };
            if c < need {
                return None;
            }
            lag
        };
        let xf = XFADE.min(want);
        for (i, o) in out[..xf].iter_mut().enumerate() {
            let g = fade_in(i, xf);
            *o = self.look[x + i] * (1.0 - g) + self.look[x + lag + i] * g;
        }
        out[xf..].copy_from_slice(&self.look[x + lag + xf..x + lag + want]);
        if let Ok(chunk) = rx.read_chunk(lag + want) {
            chunk.commit_all();
        }
        plan.remove = plan.remove.saturating_sub(lag);
        self.stats.removed += lag as u64;
        Some(want)
    }

    /// Starts replaying one period of what was just played. False when the
    /// history is too short or nothing matches.
    fn try_insert(&mut self, plan: &mut Plan) -> bool {
        let len = self.hist_len;
        if len < LAG_MAX + WIN {
            return false;
        }
        let quiet = power(&self.hist[len - WIN.max(QUIET_MAX)..len]) < QUIET_POWER;
        let lag = if quiet {
            plan.insert.clamp(LAG_MIN, QUIET_MAX)
        } else {
            let (lag, c) = best_lag(
                &self.hist[..len],
                len - WIN,
                WIN,
                LAG_MIN,
                LAG_MAX,
                false,
                &mut self.dec,
            );
            let need = if plan.urgent { MATCH_URGENT } else { MATCH };
            if c < need {
                return false;
            }
            lag
        };
        self.rep[..lag].copy_from_slice(&self.hist[len - lag..len]);
        self.rep_len = lag;
        self.rep_pos = 0;
        self.mode = Mode::Insert;
        plan.insert = plan.insert.saturating_sub(lag);
        self.stats.inserted += lag as u64;
        true
    }

    /// The ring ran dry: loop the last period, crossfading its end into
    /// its start so the loop point is seamless.
    fn start_conceal(&mut self) {
        self.stats.events += 1;
        self.mode = Mode::Conceal;
        self.conceal_age = 0;
        self.rep_pos = 0;
        let len = self.hist_len;
        if len < LAG_MAX + WIN + XFADE {
            // Nothing to continue (a new stream): silence.
            self.rep[..WIN].fill(0.0);
            self.rep_len = WIN;
            return;
        }
        let h = &self.hist[..len];
        let quiet = power(&h[len - WIN..]) < QUIET_POWER;
        let (mut lag, c) = if quiet {
            (WIN, 1.0)
        } else {
            best_lag(h, len - WIN, WIN, LAG_MIN, LAG_MAX, false, &mut self.dec)
        };
        if c < 0.3 {
            // Not periodic (noise, a consonant): loop 10 ms of it.
            lag = WIN;
        }
        self.rep[..lag].copy_from_slice(&self.hist[len - lag..len]);
        // The loop's end crossfades into what preceded its start, so
        // rep[lag - 1] -> rep[0] continues like hist[len-lag-1] -> hist[len-lag].
        let xf = XFADE.min(lag / 2);
        for j in 0..xf {
            let g = fade_in(j, xf);
            let k = lag - xf + j;
            self.rep[k] = self.rep[k] * (1.0 - g) + self.hist[len - lag - xf + j] * g;
        }
        self.rep_len = lag;
    }

    fn conceal_sample(&mut self) -> f32 {
        let age = self.conceal_age;
        let g = if age < CONCEAL_HOLD {
            1.0
        } else if age < CONCEAL_HOLD + CONCEAL_FADE {
            1.0 - (age - CONCEAL_HOLD) as f32 / CONCEAL_FADE as f32
        } else {
            0.0
        };
        let s = self.rep[self.rep_pos] * g;
        self.rep_pos += 1;
        if self.rep_pos >= self.rep_len {
            self.rep_pos = 0;
        }
        self.conceal_age = age.saturating_add(1);
        s
    }

    /// Writes concealment into `out`, or the crossfade back to the ring
    /// once it has audio again. Returns how many samples were written.
    fn conceal(&mut self, rx: &mut Consumer<f32>, out: &mut [f32], plan: &Plan) -> usize {
        let avail = rx.slots();
        let faded = self.conceal_age >= CONCEAL_HOLD + CONCEAL_FADE;
        // After a short gap resume as soon as audio is there; after a long
        // stall (faded to silence) wait for the target fill so it does not
        // run dry again at once.
        let resume = if faded {
            avail >= plan.resume_fill.max(1)
        } else {
            avail > 0
        };
        if !resume {
            for o in out.iter_mut() {
                *o = self.conceal_sample();
            }
            self.stats.concealed += out.len() as u64;
            self.remember(out);
            return out.len();
        }
        let m = XFADE.min(avail).min(out.len());
        let got = read_into(rx, &mut self.tmp[..m]);
        for (i, o) in out[..got].iter_mut().enumerate() {
            let g = fade_in(i, got);
            let c = self.conceal_sample();
            *o = c * (1.0 - g) + self.tmp[i] * g;
        }
        self.mode = Mode::Normal;
        self.remember(&out[..got]);
        got
    }
}

/// Reads up to `out.len()` samples; returns how many.
fn read_into(rx: &mut Consumer<f32>, out: &mut [f32]) -> usize {
    let k = out.len().min(rx.slots());
    if k == 0 {
        return 0;
    }
    if let Ok(chunk) = rx.read_chunk(k) {
        let (a, b) = chunk.as_slices();
        out[..a.len()].copy_from_slice(a);
        out[a.len()..k].copy_from_slice(b);
        chunk.commit_all();
        k
    } else {
        0
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rtrb::{Producer, RingBuffer};

    fn push(tx: &mut Producer<f32>, x: &[f32]) {
        let chunk = tx.write_chunk_uninit(x.len()).unwrap();
        chunk.fill_from_iter(x.iter().copied());
    }

    /// A voiced vowel: 125 Hz pulse train through two resonances.
    fn vowel(n: usize, start: usize) -> Vec<f32> {
        let mut out = Vec::with_capacity(n);
        let (mut y1, mut y2, mut z1, mut z2) = (0.0f32, 0.0f32, 0.0f32, 0.0f32);
        let res = |f: f32, bw: f32| {
            let r = (-std::f32::consts::PI * bw / 48_000.0).exp();
            (
                2.0 * r * (2.0 * std::f32::consts::PI * f / 48_000.0).cos(),
                -r * r,
            )
        };
        let (a1, a2) = res(700.0, 80.0);
        let (b1, b2) = res(1200.0, 90.0);
        for i in 0..(start + n) {
            let pulse = if i % 384 == 0 { 1.0 } else { 0.0 };
            let y = pulse + a1 * y1 + a2 * y2;
            y2 = y1;
            y1 = y;
            let z = y + b1 * z1 + b2 * z2;
            z2 = z1;
            z1 = z;
            if i >= start {
                out.push(z * 0.002);
            }
        }
        out
    }

    /// Largest sample-to-sample step: a click shows as a jump far above the
    /// signal's own.
    fn max_step(x: &[f32]) -> f32 {
        x.windows(2)
            .map(|w| (w[1] - w[0]).abs())
            .fold(0.0, f32::max)
    }

    #[test]
    fn passes_audio_through_unchanged() {
        let (mut tx, mut rx) = RingBuffer::new(48_000);
        let x = vowel(9600, 0);
        push(&mut tx, &x);
        let mut s = Stretcher::new();
        let mut plan = Plan::default();
        let mut out = vec![0.0; 9600];
        for c in out.chunks_mut(480) {
            s.pull(&mut rx, c, &mut plan);
        }
        assert_eq!(out, x);
        assert_eq!(s.stats, StretchStats::default());
    }

    #[test]
    fn conceals_a_gap_and_crossfades_back() {
        let (mut tx, mut rx) = RingBuffer::new(48_000);
        let x = vowel(14_400, 0);
        push(&mut tx, &x[..4800]);
        let mut s = Stretcher::new();
        let mut plan = Plan::default();
        let mut out = vec![0.0; 6000];
        for c in out.chunks_mut(240) {
            s.pull(&mut rx, c, &mut plan);
            if s.concealing() && rx.slots() == 0 && s.stats.concealed >= 720 {
                // 15 ms late, the rest arrives.
                push(&mut tx, &x[4800..]);
            }
        }
        assert_eq!(s.stats.events, 1);
        assert!(s.stats.concealed >= 720, "{:?}", s.stats);
        // No click: no step much larger than the vowel's own.
        let natural = max_step(&x);
        assert!(
            max_step(&out) < 1.5 * natural,
            "{} vs {}",
            max_step(&out),
            natural
        );
        // The concealment kept the level up (no hole of silence).
        let gap = &out[4800..5280];
        assert!(power(gap) > 0.3 * power(&x[4320..4800]));
    }

    #[test]
    fn long_stall_fades_out_and_waits_for_the_fill() {
        let (mut tx, mut rx) = RingBuffer::new(48_000);
        push(&mut tx, &vowel(4800, 0));
        let mut s = Stretcher::new();
        let mut plan = Plan {
            resume_fill: 960,
            ..Plan::default()
        };
        let mut out = vec![0.0; 480];
        for _ in 0..30 {
            s.pull(&mut rx, &mut out, &mut plan);
        }
        // 250 ms dry: faded to silence.
        assert!(out.iter().all(|&v| v == 0.0));
        push(&mut tx, &vowel(480, 0));
        s.pull(&mut rx, &mut out, &mut plan);
        assert!(s.concealing(), "resumed below the fill target");
        push(&mut tx, &vowel(960, 480));
        s.pull(&mut rx, &mut out, &mut plan);
        assert!(!s.concealing());
    }

    #[test]
    fn removes_whole_periods_from_a_vowel_without_clicks() {
        let (mut tx, mut rx) = RingBuffer::new(96_000);
        let x = vowel(48_000, 0);
        push(&mut tx, &x);
        let mut s = Stretcher::new();
        let mut plan = Plan {
            remove: 2400,
            ..Plan::default()
        };
        let mut out = vec![0.0; 24_000];
        for c in out.chunks_mut(480) {
            s.pull(&mut rx, c, &mut plan);
        }
        assert!(
            (2400 - 384..=2400).contains(&s.stats.removed),
            "{:?}",
            s.stats
        );
        // Splices land on whole periods (384 samples at 125 Hz).
        assert_eq!(s.stats.removed % 384, 0, "{:?}", s.stats);
        assert_eq!(rx.slots() as u64, 24_000 - s.stats.removed);
        assert!(max_step(&out) < 1.2 * max_step(&x));
    }

    #[test]
    fn removes_quickly_in_silence_and_skips_noise() {
        let (mut tx, mut rx) = RingBuffer::new(96_000);
        push(&mut tx, &vec![0.0; 19_200]);
        let mut s = Stretcher::new();
        let mut plan = Plan {
            remove: 1920,
            ..Plan::default()
        };
        let mut out = vec![0.0; 480];
        for _ in 0..4 {
            s.pull(&mut rx, &mut out, &mut plan);
        }
        // The first block only builds history; then 20 ms per block.
        assert_eq!(s.stats.removed, 1920);

        // White-ish noise has no period: nothing is removed.
        let (mut tx, mut rx) = RingBuffer::new(96_000);
        let mut seed = 12345u32;
        let noise: Vec<f32> = (0..19_200)
            .map(|_| {
                seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                (seed >> 8) as f32 / (1u32 << 24) as f32 * 0.2 - 0.1
            })
            .collect();
        push(&mut tx, &noise);
        let mut s = Stretcher::new();
        let mut plan = Plan {
            remove: 1920,
            ..Plan::default()
        };
        for _ in 0..8 {
            s.pull(&mut rx, &mut out[..480], &mut plan);
        }
        assert_eq!(s.stats.removed, 0);
    }

    #[test]
    fn inserts_a_period_when_asked() {
        let (mut tx, mut rx) = RingBuffer::new(96_000);
        let x = vowel(24_000, 0);
        push(&mut tx, &x);
        let mut s = Stretcher::new();
        let mut out = vec![0.0; 2400];
        let mut plan = Plan::default();
        s.pull(&mut rx, &mut out, &mut plan);
        plan.insert = 300;
        s.pull(&mut rx, &mut out, &mut plan);
        assert_eq!(s.stats.inserted, 384, "{:?}", s.stats);
        assert_eq!(rx.slots(), 24_000 - 4800 + 384);
        assert!(max_step(&out) < 1.2 * max_step(&x));
    }
}
