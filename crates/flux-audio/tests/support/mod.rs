//! Test material and measurements for the engine tests.
//!
//! Deterministic synthetic signals (48 kHz): a speech-like source with voiced
//! formant syllables, fricatives and pauses, plus typical voice-chat noises
//! (pink noise, keyboard-like clicks); and the measurements the tests make on
//! them: latency by cross-correlation and phase slope, echo return loss
//! enhancement, clicks.

use std::f32::consts::PI;

use flux_audio::analysis::power_db;
use flux_audio::frame::SAMPLE_RATE;
use realfft::RealFftPlanner;

/// xorshift64* generator; deterministic across platforms.
#[derive(Clone)]
pub struct Rng(u64);

impl Rng {
    pub fn new(seed: u64) -> Self {
        Self(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1)
    }

    pub fn next_u64(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.0 = x;
        x.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }

    /// Uniform in [0, 1).
    pub fn uniform(&mut self) -> f32 {
        (self.next_u64() >> 40) as f32 / (1u64 << 24) as f32
    }

    /// Uniform in [-1, 1).
    pub fn bipolar(&mut self) -> f32 {
        self.uniform() * 2.0 - 1.0
    }

    pub fn range(&mut self, lo: f32, hi: f32) -> f32 {
        lo + (hi - lo) * self.uniform()
    }

    /// Standard normal (Box-Muller).
    pub fn gaussian(&mut self) -> f32 {
        let u1 = self.uniform().max(1e-7);
        let u2 = self.uniform();
        (-2.0 * u1.ln()).sqrt() * (2.0 * PI * u2).cos()
    }
}

/// Two-pole resonator used as a formant filter.
#[derive(Clone, Copy, Default)]
struct Resonator {
    a1: f32,
    a2: f32,
    gain: f32,
    y1: f32,
    y2: f32,
}

impl Resonator {
    fn set(&mut self, freq: f32, bandwidth: f32) {
        let fs = SAMPLE_RATE as f32;
        let r = (-PI * bandwidth / fs).exp();
        self.a1 = -2.0 * r * (2.0 * PI * freq / fs).cos();
        self.a2 = r * r;
        self.gain = 1.0 - r;
    }

    fn tick(&mut self, x: f32) -> f32 {
        let y = self.gain * x - self.a1 * self.y1 - self.a2 * self.y2;
        self.y2 = self.y1;
        self.y1 = y;
        y
    }
}

const VOWELS: [[f32; 3]; 6] = [
    [730.0, 1090.0, 2440.0],
    [270.0, 2290.0, 3010.0],
    [300.0, 870.0, 2240.0],
    [530.0, 1840.0, 2480.0],
    [570.0, 840.0, 2410.0],
    [440.0, 1020.0, 2240.0],
];

/// Speech-like signal: syllables of formant-filtered glottal pulses with
/// pitch movement, fricative bursts and pauses; normalized to -20 dBFS RMS
/// over the active parts.
pub fn speech_like(len: usize, seed: u64) -> Vec<f32> {
    let fs = SAMPLE_RATE as f32;
    let mut rng = Rng::new(seed);
    let mut out = vec![0.0f32; len];
    let mut formants = [Resonator::default(); 3];
    let mut hp_prev = 0.0f32;
    let mut pos = 0usize;
    let mut phase = 0.0f32;
    let mut glottal = 0.0f32;
    let f0_base = rng.range(95.0, 210.0);
    while pos < len {
        let kind = rng.uniform();
        if kind < 0.15 {
            // Pause.
            pos += (rng.range(0.12, 0.45) * fs) as usize;
            continue;
        }
        if kind < 0.35 {
            // Fricative: high-passed noise burst.
            let n = (rng.range(0.05, 0.12) * fs) as usize;
            let amp = rng.range(0.02, 0.06);
            for i in 0..n.min(len.saturating_sub(pos)) {
                let env = (PI * i as f32 / n as f32).sin();
                let w = rng.gaussian();
                let hp = w - hp_prev;
                hp_prev = w;
                out[pos + i] += amp * env * hp;
            }
            pos += n;
            continue;
        }
        // Voiced syllable.
        let n = (rng.range(0.12, 0.32) * fs) as usize;
        let v = VOWELS[(rng.next_u64() % VOWELS.len() as u64) as usize];
        for (k, f) in formants.iter_mut().enumerate() {
            f.set(v[k] * rng.range(0.92, 1.08), 60.0 + 40.0 * k as f32);
        }
        let f0_start = f0_base * rng.range(0.85, 1.2);
        let f0_end = f0_base * rng.range(0.75, 1.15);
        let amp = rng.range(0.6, 1.0);
        for i in 0..n.min(len.saturating_sub(pos)) {
            let t = i as f32 / n as f32;
            let f0 =
                f0_start + (f0_end - f0_start) * t + 3.0 * (2.0 * PI * 5.5 * i as f32 / fs).sin();
            phase += f0 / fs;
            let mut excitation = 0.0;
            if phase >= 1.0 {
                phase -= 1.0;
                excitation = 1.0;
            }
            // Leaky integration approximates the glottal spectral tilt.
            glottal = 0.97 * glottal + excitation + 0.01 * rng.gaussian();
            let mut s = glottal;
            let mut y = 0.0;
            for f in formants.iter_mut() {
                y += f.tick(s);
                s *= 0.7;
            }
            let env = (PI * t).sin().powf(0.6);
            out[pos + i] += amp * env * y;
        }
        pos += n;
    }
    normalize_active_rms(&mut out, -20.0);
    out
}

fn normalize_active_rms(x: &mut [f32], target_db: f32) {
    let active: Vec<f32> = x.iter().copied().filter(|v| v.abs() > 1e-4).collect();
    if active.is_empty() {
        return;
    }
    let rms = (active.iter().map(|v| v * v).sum::<f32>() / active.len() as f32).sqrt();
    let g = 10f32.powf(target_db / 20.0) / rms.max(1e-9);
    for v in x.iter_mut() {
        *v *= g;
    }
}

/// White noise with unit-variance Gaussian samples scaled by `amp`.
pub fn white_noise(len: usize, amp: f32, seed: u64) -> Vec<f32> {
    let mut rng = Rng::new(seed);
    (0..len).map(|_| amp * rng.gaussian()).collect()
}

/// Pink (1/f) noise, Paul Kellet's filter, RMS normalized to `amp`.
pub fn pink_noise(len: usize, amp: f32, seed: u64) -> Vec<f32> {
    let mut rng = Rng::new(seed);
    let (mut b0, mut b1, mut b2, mut b3, mut b4, mut b5, mut b6) =
        (0f32, 0f32, 0f32, 0f32, 0f32, 0f32, 0f32);
    let mut out: Vec<f32> = (0..len)
        .map(|_| {
            let w = rng.gaussian();
            b0 = 0.99886 * b0 + w * 0.0555179;
            b1 = 0.99332 * b1 + w * 0.0750759;
            b2 = 0.969 * b2 + w * 0.153_852;
            b3 = 0.86650 * b3 + w * 0.3104856;
            b4 = 0.55000 * b4 + w * 0.5329522;
            b5 = -0.7616 * b5 - w * 0.0168980;
            let p = b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362;
            b6 = w * 0.115926;
            p
        })
        .collect();
    let rms = (out.iter().map(|v| v * v).sum::<f32>() / len.max(1) as f32).sqrt();
    for v in out.iter_mut() {
        *v *= amp / rms.max(1e-9);
    }
    out
}

/// Keyboard/mouse-like clicks: short decaying high-passed noise bursts at
/// random times, about `rate_hz` per second.
pub fn clicks(len: usize, rate_hz: f32, amp: f32, seed: u64) -> Vec<f32> {
    let fs = SAMPLE_RATE as f32;
    let mut rng = Rng::new(seed);
    let mut out = vec![0.0f32; len];
    let mut pos = 0usize;
    loop {
        let gap = (-rng.uniform().max(1e-6).ln() / rate_hz * fs) as usize;
        pos += gap.max(1);
        if pos >= len {
            break;
        }
        let n = (rng.range(0.004, 0.015) * fs) as usize;
        let a = amp * rng.range(0.4, 1.0);
        let mut prev = 0.0;
        for i in 0..n.min(len - pos) {
            let env = (-(i as f32) / (n as f32 * 0.25)).exp();
            let w = rng.gaussian();
            out[pos + i] += a * env * (w - prev);
            prev = w;
        }
    }
    out
}

/// Sum of `speech` and `noise` scaled to `snr_db` (powers over the whole
/// signals).
pub fn mix_at_snr(speech: &[f32], noise: &[f32], snr_db: f32) -> Vec<f32> {
    let n = speech.len().min(noise.len());
    let ps = speech[..n].iter().map(|v| v * v).sum::<f32>() / n.max(1) as f32;
    let pn = noise[..n].iter().map(|v| v * v).sum::<f32>() / n.max(1) as f32;
    let g = (ps / pn.max(1e-12) / 10f32.powf(snr_db / 10.0)).sqrt();
    speech[..n]
        .iter()
        .zip(&noise[..n])
        .map(|(s, w)| s + g * w)
        .collect()
}

/// A small synthetic room impulse response: direct path plus exponentially
/// decaying sparse reflections, unit energy.
pub fn room_impulse_response(len: usize, rt60_s: f32, seed: u64) -> Vec<f32> {
    let fs = SAMPLE_RATE as f32;
    let mut rng = Rng::new(seed);
    let mut h = vec![0.0f32; len.max(1)];
    h[0] = 1.0;
    let decay = 6.9 / (rt60_s * fs);
    for (i, v) in h.iter_mut().enumerate().skip(48) {
        if rng.uniform() < 0.1 {
            *v += 0.5 * rng.gaussian() * (-(i as f32) * decay).exp();
        }
    }
    let e = h.iter().map(|v| v * v).sum::<f32>().sqrt();
    for v in h.iter_mut() {
        *v /= e;
    }
    h
}

/// Direct-form convolution over the non-zero taps of `h`, truncated to
/// `x.len()` (test helper; not real-time).
pub fn convolve(x: &[f32], h: &[f32]) -> Vec<f32> {
    let taps: Vec<(usize, f32)> = h
        .iter()
        .copied()
        .enumerate()
        .filter(|&(_, v)| v != 0.0)
        .collect();
    let mut y = vec![0.0f32; x.len()];
    for (k, hk) in taps {
        for i in k..x.len() {
            y[i] += hk * x[i - k];
        }
    }
    y
}

/// Echo return loss enhancement: how much quieter `processed` is than
/// `captured` over the same span, in dB.
pub fn erle_db(captured: &[f32], processed: &[f32]) -> f32 {
    power_db(captured) - power_db(processed)
}

/// Result of [`estimate_delay`].
#[derive(Clone, Copy, Debug)]
pub struct DelayEstimate {
    /// Lag in samples at which `output` best matches `input`.
    pub lag: usize,
    /// Normalized cross-correlation at that lag, in [-1, 1].
    pub correlation: f32,
}

/// Finds the lag `d` in `0..=max_lag` maximizing the normalized correlation
/// between `output[n]` and `input[n - d]` (FFT based).
pub fn estimate_delay(input: &[f32], output: &[f32], max_lag: usize) -> DelayEstimate {
    let n = input.len().min(output.len());
    let size = (n + max_lag + 1).next_power_of_two();
    let mut planner = RealFftPlanner::<f64>::new();
    let fwd = planner.plan_fft_forward(size);
    let inv = planner.plan_fft_inverse(size);
    let mut a = vec![0.0f64; size];
    let mut b = vec![0.0f64; size];
    for i in 0..n {
        a[i] = input[i] as f64;
        b[i] = output[i] as f64;
    }
    let mut fa = fwd.make_output_vec();
    let mut fb = fwd.make_output_vec();
    fwd.process(&mut a, &mut fa).expect("fft");
    fwd.process(&mut b, &mut fb).expect("fft");
    // corr[d] = sum_n out[n] * in[n - d]  ->  IFFT(FB * conj(FA))
    let mut prod: Vec<_> = fa
        .iter()
        .zip(fb.iter())
        .map(|(x, y)| y * x.conj())
        .collect();
    let mut corr = inv.make_output_vec();
    inv.process(&mut prod, &mut corr).expect("ifft");

    let in_energy: f64 = input[..n].iter().map(|&v| (v as f64).powi(2)).sum();
    let out_energy: f64 = output[..n].iter().map(|&v| (v as f64).powi(2)).sum();
    let norm = (in_energy * out_energy).sqrt().max(1e-20) * size as f64;
    let mut best = DelayEstimate {
        lag: 0,
        correlation: f32::MIN,
    };
    for (lag, &c) in corr.iter().enumerate().take(max_lag + 1) {
        let v = (c / norm) as f32;
        if v > best.correlation {
            best = DelayEstimate {
                lag,
                correlation: v,
            };
        }
    }
    best
}

/// Result of [`estimate_group_delay`].
#[derive(Clone, Copy, Debug)]
pub struct GroupDelay {
    /// Coherence-weighted mean group delay in samples.
    pub samples: f64,
    /// Mean magnitude-squared coherence over the band (0..1).
    pub coherence: f64,
}

/// Latency from the phase slope of the input->output cross spectrum
/// (Welch, Hann, 16384-point segments, 50% overlap), weighted by coherence
/// over `[lo_hz, hi_hz]` at 48 kHz.
///
/// Unlike the cross-correlation peak, this is not biased when a processor
/// reshapes the spectrum or attenuates parts of the signal, which noise
/// suppressors do by design. Unambiguous for delays below 8192 samples.
pub fn estimate_group_delay(
    input: &[f32],
    output: &[f32],
    lo_hz: f64,
    hi_hz: f64,
) -> Option<GroupDelay> {
    const NFFT: usize = 16384;
    let n = input.len().min(output.len());
    if n < NFFT {
        return None;
    }
    let window: Vec<f64> = (0..NFFT)
        .map(|i| 0.5 - 0.5 * (2.0 * std::f64::consts::PI * i as f64 / NFFT as f64).cos())
        .collect();
    let mut planner = RealFftPlanner::<f64>::new();
    let fft = planner.plan_fft_forward(NFFT);
    let bins = NFFT / 2 + 1;
    let mut sxy = vec![realfft::num_complex::Complex64::new(0.0, 0.0); bins];
    let mut sxx = vec![0.0f64; bins];
    let mut syy = vec![0.0f64; bins];
    let (mut a, mut b) = (fft.make_input_vec(), fft.make_input_vec());
    let (mut fa, mut fb) = (fft.make_output_vec(), fft.make_output_vec());
    let mut start = 0;
    while start + NFFT <= n {
        for i in 0..NFFT {
            a[i] = input[start + i] as f64 * window[i];
            b[i] = output[start + i] as f64 * window[i];
        }
        fft.process(&mut a, &mut fa).ok()?;
        fft.process(&mut b, &mut fb).ok()?;
        for k in 0..bins {
            sxy[k] += fb[k] * fa[k].conj();
            sxx[k] += fa[k].norm_sqr();
            syy[k] += fb[k].norm_sqr();
        }
        start += NFFT / 2;
    }
    let k0 = ((lo_hz / 48_000.0) * NFFT as f64) as usize;
    let k1 = (((hi_hz / 48_000.0) * NFFT as f64) as usize).min(bins - 2);
    let coh = |k: usize| sxy[k].norm_sqr() / (sxx[k] * syy[k]).max(1e-300);
    let (mut num, mut den, mut coh_sum, mut count) = (0.0f64, 0.0f64, 0.0f64, 0.0f64);
    for k in k0.max(1)..k1 {
        let w = coh(k).min(coh(k + 1));
        let dphi = (sxy[k + 1] * sxy[k].conj()).arg();
        num += w * (-dphi * NFFT as f64 / (2.0 * std::f64::consts::PI));
        den += w;
        coh_sum += coh(k);
        count += 1.0;
    }
    (den > 0.0).then(|| GroupDelay {
        samples: num / den,
        coherence: coh_sum / count.max(1.0),
    })
}

/// Processing latency in samples: the cross-correlation peak gives a coarse
/// alignment (exact for most models, but biased when a suppressor reshapes
/// the spectrum), then the group delay of the aligned pair refines it
/// (unbiased, but only accurate for small residual delays). Returns the
/// latency and the coherence of the refinement.
pub fn estimate_latency(input: &[f32], output: &[f32], max_lag: usize) -> Option<(f64, f64)> {
    let coarse = estimate_delay(input, output, max_lag);
    let lag = coarse.lag;
    let n = input.len().min(output.len());
    if n <= lag {
        return None;
    }
    // output[n] ~ input[n - lag]: compare input[..n - lag] with output[lag..].
    let fine = estimate_group_delay(&input[..n - lag], &output[lag..n], 300.0, 6000.0)?;
    Some((lag as f64 + fine.samples, fine.coherence))
}

/// Largest absolute sample-to-sample step, a simple click detector.
pub fn max_step(x: &[f32]) -> f32 {
    x.windows(2)
        .map(|w| (w[1] - w[0]).abs())
        .fold(0.0, f32::max)
}

/// The 16-bit PCM mono 48 kHz WAV files in `$FLUX_AUDIO_SPEECH_DIR` (real
/// noisy speech, such as the DNS5 headset clips), sorted by name, with their
/// samples; empty when the variable is not set.
pub fn speech_clips() -> Vec<(String, Vec<f32>)> {
    let Some(dir) = std::env::var_os("FLUX_AUDIO_SPEECH_DIR") else {
        return Vec::new();
    };
    let mut paths: Vec<_> = std::fs::read_dir(dir)
        .expect("FLUX_AUDIO_SPEECH_DIR")
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.extension().is_some_and(|e| e == "wav"))
        .collect();
    paths.sort();
    paths
        .into_iter()
        .map(|p| {
            let name = p.file_stem().unwrap().to_string_lossy().into_owned();
            (name, read_wav_mono16(&p))
        })
        .collect()
}

fn read_wav_mono16(path: &std::path::Path) -> Vec<f32> {
    let b = std::fs::read(path).expect("wav");
    assert_eq!(&b[0..4], b"RIFF", "{}", path.display());
    let mut i = 12;
    while i + 8 <= b.len() {
        let len = u32::from_le_bytes(b[i + 4..i + 8].try_into().unwrap()) as usize;
        let body = &b[i + 8..(i + 8 + len).min(b.len())];
        match &b[i..i + 4] {
            b"fmt " => {
                let channels = u16::from_le_bytes([body[2], body[3]]);
                let rate = u32::from_le_bytes(body[4..8].try_into().unwrap());
                let bits = u16::from_le_bytes([body[14], body[15]]);
                assert!(
                    channels == 1 && rate == SAMPLE_RATE && bits == 16,
                    "{}: want 16-bit mono 48 kHz",
                    path.display()
                );
            }
            b"data" => {
                return body
                    .chunks_exact(2)
                    .map(|c| i16::from_le_bytes([c[0], c[1]]) as f32 / 32768.0)
                    .collect();
            }
            _ => {}
        }
        i += 8 + len + (len & 1);
    }
    panic!("{}: no data chunk", path.display());
}
