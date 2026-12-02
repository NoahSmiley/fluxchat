//! Resampling.
//!
//! * [`resample_resampy`]: offline, arbitrary ratio. A line-for-line port of
//!   `resampy.resample` (the `kaiser_best`/`kaiser_fast` band-limited sinc
//!   interpolators). librosa 0.9 uses it by default, so this is what Microsoft's
//!   `dnsmos_local.py` runs when it converts 48 kHz clips to 16 kHz; matching
//!   it keeps DNSMOS scores comparable with published numbers.
//! * [`Decimator`] / [`Interpolator`]: streaming integer-ratio polyphase FIR
//!   resamplers with exact integer group delay, used to run models whose
//!   native rate is 48 kHz / M inside the 48 kHz engine.

use std::f64::consts::PI;

/// resampy's precomputed filters (resampy >= 0.3; what librosa 0.9 uses).
/// resampy ships these as tables; they are regenerated here from their
/// parameters (rolloff exact from the tables, Kaiser beta recovered from the
/// tables to within 3e-11 of every coefficient).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ResampyFilter {
    /// 50 zero crossings, 2^13 table points per crossing, beta 12.9846,
    /// rolloff 0.9173 (librosa's default `res_type`).
    KaiserBest,
    /// 24 zero crossings, 2^9 points per crossing, beta 9.9032, rolloff 0.8682.
    KaiserFast,
}

impl ResampyFilter {
    /// (zero crossings, log2 points per crossing, Kaiser beta, rolloff)
    fn params(self) -> (usize, u32, f64, f64) {
        match self {
            ResampyFilter::KaiserBest => (50, 13, 12.984585290509733, 0.9173473712608761),
            ResampyFilter::KaiserFast => (24, 9, 9.903224358741634, 0.8682120388377784),
        }
    }
}

/// Zeroth-order modified Bessel function of the first kind.
fn bessel_i0(x: f64) -> f64 {
    let mut sum = 1.0;
    let mut term = 1.0;
    let q = x * x / 4.0;
    let mut k = 1.0;
    loop {
        term *= q / (k * k);
        sum += term;
        if term < sum * 1e-17 {
            break;
        }
        k += 1.0;
    }
    sum
}

/// resampy.filters.sinc_window with a Kaiser taper: the right half of the
/// windowed-sinc interpolation filter, sampled at 2^precision points per
/// zero crossing.
fn sinc_window(
    num_zeros: usize,
    precision_bits: u32,
    beta: f64,
    rolloff: f64,
) -> (Vec<f64>, usize) {
    let num_bits = 1usize << precision_bits;
    let n = num_bits * num_zeros;
    let i0_beta = bessel_i0(beta);
    let win = (0..=n)
        .map(|i| {
            // np.linspace(0, num_zeros, n + 1)[i] == i / num_bits
            let t = rolloff * (i as f64 / num_bits as f64);
            let sinc = if t == 0.0 {
                1.0
            } else {
                (PI * t).sin() / (PI * t)
            };
            // scipy.signal.windows.kaiser(2n + 1, beta)[n + i]
            let r = i as f64 / n as f64;
            let taper = bessel_i0(beta * (1.0 - r * r).max(0.0).sqrt()) / i0_beta;
            rolloff * sinc * taper
        })
        .collect();
    (win, num_bits)
}

fn filter_table(filter: ResampyFilter) -> (&'static [f64], usize) {
    use std::sync::OnceLock;
    static BEST: OnceLock<(Vec<f64>, usize)> = OnceLock::new();
    static FAST: OnceLock<(Vec<f64>, usize)> = OnceLock::new();
    let cell = match filter {
        ResampyFilter::KaiserBest => &BEST,
        ResampyFilter::KaiserFast => &FAST,
    };
    let (win, n) = cell.get_or_init(|| {
        let (zeros, bits, beta, rolloff) = filter.params();
        sinc_window(zeros, bits, beta, rolloff)
    });
    (win.as_slice(), *n)
}

/// Port of `resampy.resample(x, sr_orig, sr_new, filter=...)` followed by
/// librosa's `fix_length` to `ceil(len * ratio)`. Checked against the real
/// thing: DNSMOS scores computed through it match `dnsmos_local.py`
/// (librosa 0.9.2 + resampy 0.4.3) to four decimals.
pub fn resample_resampy(x: &[f64], sr_orig: u32, sr_new: u32, filter: ResampyFilter) -> Vec<f64> {
    if sr_orig == sr_new {
        return x.to_vec();
    }
    let sample_ratio = sr_new as f64 / sr_orig as f64;
    let (table, num_table) = filter_table(filter);
    let mut interp_win = table.to_vec();
    if sample_ratio < 1.0 {
        for w in interp_win.iter_mut() {
            *w *= sample_ratio;
        }
    }
    let mut interp_delta = vec![0.0; interp_win.len()];
    for i in 0..interp_win.len() - 1 {
        interp_delta[i] = interp_win[i + 1] - interp_win[i];
    }

    // resampy 0.4: int(len * sr_new / sr_orig), t_out = arange(n_out) * (1 / ratio)
    let n_out = (x.len() as f64 * sr_new as f64 / sr_orig as f64) as usize;
    let mut y = vec![0.0f64; n_out];
    let scale = sample_ratio.min(1.0);
    let time_increment = 1.0 / sample_ratio;
    let index_step = (scale * num_table as f64) as usize;
    let nwin = interp_win.len();
    let n_orig = x.len();

    for (t, out) in y.iter_mut().enumerate() {
        let time_register = t as f64 * time_increment;
        let n = time_register as usize;
        let mut frac = scale * (time_register - n as f64);
        let mut index_frac = frac * num_table as f64;
        let mut offset = index_frac as usize;
        let mut eta = index_frac - offset as f64;
        let mut acc = 0.0;

        let i_max = (n + 1).min((nwin - offset) / index_step);
        for i in 0..i_max {
            let idx = offset + i * index_step;
            acc += (interp_win[idx] + eta * interp_delta[idx]) * x[n - i];
        }

        frac = scale - frac;
        index_frac = frac * num_table as f64;
        offset = index_frac as usize;
        eta = index_frac - offset as f64;
        let k_max = (n_orig.saturating_sub(n + 1)).min((nwin - offset) / index_step);
        for k in 0..k_max {
            let idx = offset + k * index_step;
            acc += (interp_win[idx] + eta * interp_delta[idx]) * x[n + k + 1];
        }
        *out = acc;
    }

    // librosa: fix_length(y_hat, ceil(len * ratio))
    let target = (x.len() as f64 * sample_ratio).ceil() as usize;
    y.resize(target, 0.0);
    y
}

/// Convenience wrapper for `f32` audio.
pub fn resample_f32(x: &[f32], sr_orig: u32, sr_new: u32, filter: ResampyFilter) -> Vec<f32> {
    let xd: Vec<f64> = x.iter().map(|&v| v as f64).collect();
    resample_resampy(&xd, sr_orig, sr_new, filter)
        .into_iter()
        .map(|v| v as f32)
        .collect()
}

/// Kaiser-windowed sinc low-pass, odd length (integer group delay),
/// normalized to unit DC gain.
fn lowpass_taps(num_taps: usize, cutoff: f64, beta: f64) -> Vec<f32> {
    assert!(num_taps % 2 == 1);
    let center = (num_taps / 2) as f64;
    let i0_beta = bessel_i0(beta);
    let mut taps: Vec<f64> = (0..num_taps)
        .map(|k| {
            let t = k as f64 - center;
            let x = 2.0 * cutoff * t;
            let sinc = if x == 0.0 {
                1.0
            } else {
                (PI * x).sin() / (PI * x)
            };
            let r = t / center;
            let w = bessel_i0(beta * (1.0 - r * r).max(0.0).sqrt()) / i0_beta;
            2.0 * cutoff * sinc * w
        })
        .collect();
    let sum: f64 = taps.iter().sum();
    for t in taps.iter_mut() {
        *t /= sum;
    }
    taps.into_iter().map(|t| t as f32).collect()
}

fn default_taps(factor: usize) -> Vec<f32> {
    // Pass band to ~0.45 of the low-rate band, ~80 dB stop band.
    lowpass_taps(48 * factor + 1, 0.46 / factor as f64, 8.0)
}

/// Streaming decimator by an integer factor (anti-alias FIR + keep every
/// `factor`-th sample, phase 0). Group delay `(taps - 1) / 2` input samples.
pub struct Decimator {
    factor: usize,
    taps: Vec<f32>,
    buf: Vec<f32>,
}

impl Decimator {
    pub fn new(factor: usize) -> Self {
        assert!(factor >= 1);
        let taps = default_taps(factor);
        let buf = vec![0.0; taps.len() - 1];
        Self { factor, taps, buf }
    }

    /// Group delay in input (high-rate) samples.
    pub fn delay(&self) -> usize {
        (self.taps.len() - 1) / 2
    }

    /// `input.len()` must be a multiple of `factor`; writes `input.len() / factor` samples.
    pub fn process(&mut self, input: &[f32], output: &mut [f32]) {
        debug_assert_eq!(input.len() % self.factor, 0);
        debug_assert_eq!(output.len(), input.len() / self.factor);
        let hist = self.taps.len() - 1;
        self.buf.extend_from_slice(input);
        for (j, out) in output.iter_mut().enumerate() {
            // y[j] = sum_k h[k] x[j*M - k], newest sample at buf[hist + j*M]
            let newest = hist + j * self.factor;
            let mut acc = 0.0f32;
            for (k, &h) in self.taps.iter().enumerate() {
                acc += h * self.buf[newest - k];
            }
            *out = acc;
        }
        let drop = self.buf.len() - hist;
        self.buf.drain(..drop);
    }

    pub fn reset(&mut self) {
        let hist = self.taps.len() - 1;
        self.buf.clear();
        self.buf.resize(hist, 0.0);
    }
}

/// Streaming interpolator by an integer factor (zero stuffing + FIR, gain
/// compensated). Group delay `(taps - 1) / 2` output (high-rate) samples.
pub struct Interpolator {
    factor: usize,
    taps: Vec<f32>,
    hist: Vec<f32>,
}

impl Interpolator {
    pub fn new(factor: usize) -> Self {
        assert!(factor >= 1);
        let taps = default_taps(factor);
        let len = taps.len().div_ceil(factor);
        Self {
            factor,
            taps,
            hist: vec![0.0; len],
        }
    }

    /// Group delay in output (high-rate) samples.
    pub fn delay(&self) -> usize {
        (self.taps.len() - 1) / 2
    }

    /// Writes `input.len() * factor` samples.
    pub fn process(&mut self, input: &[f32], output: &mut [f32]) {
        debug_assert_eq!(output.len(), input.len() * self.factor);
        let m = self.factor;
        let len = self.hist.len();
        for (j, &x) in input.iter().enumerate() {
            self.hist.rotate_right(1);
            self.hist[0] = x;
            for r in 0..m {
                // v[jM + r] = M * sum_i h[r + iM] * e[j - i]
                let mut acc = 0.0f32;
                let mut i = 0;
                while i < len {
                    let k = r + i * m;
                    if k >= self.taps.len() {
                        break;
                    }
                    acc += self.taps[k] * self.hist[i];
                    i += 1;
                }
                output[j * m + r] = acc * m as f32;
            }
        }
    }

    pub fn reset(&mut self) {
        self.hist.iter_mut().for_each(|v| *v = 0.0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resampy_identity_ratio_and_lengths() {
        let x: Vec<f64> = (0..48_000).map(|i| (i as f64 * 0.01).sin()).collect();
        let y = resample_resampy(&x, 48_000, 16_000, ResampyFilter::KaiserBest);
        assert_eq!(y.len(), 16_000);
        // A 76 Hz sine survives decimation with negligible error.
        let mut err = 0.0f64;
        for (i, v) in y.iter().enumerate().skip(200).take(15_000) {
            err = err.max((v - (i as f64 * 0.03).sin()).abs());
        }
        assert!(err < 1e-3, "err {err}");
    }

    #[test]
    fn decimator_interpolator_round_trip_delay() {
        let m = 3;
        let mut d = Decimator::new(m);
        let mut u = Interpolator::new(m);
        let n = 48_000;
        let x: Vec<f32> = (0..n)
            .map(|i| (2.0 * std::f32::consts::PI * 300.0 * i as f32 / 48_000.0).sin())
            .collect();
        let mut y = vec![0.0f32; n];
        let mut low = vec![0.0f32; 160];
        for (xc, yc) in x.chunks(480).zip(y.chunks_mut(480)) {
            d.process(xc, &mut low);
            u.process(&low, yc);
        }
        let delay = d.delay() + u.delay();
        let mut err = 0.0f32;
        for i in 2000..n {
            err = err.max((y[i] - x[i - delay]).abs());
        }
        assert!(err < 2e-3, "err {err}");
    }
}
