//! Deterministic synthetic test material (48 kHz): a speech-like source with
//! voiced formant syllables, fricatives and pauses, plus typical voice-chat
//! noises (pink noise, mains hum, keyboard-like clicks). Used by the tests,
//! by the bench's `mix` command and as the probe for latency measurement.

use std::f32::consts::PI;

use crate::frame::SAMPLE_RATE;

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
            b2 = 0.96900 * b2 + w * 0.1538520;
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

/// Mains hum: fundamental plus decaying odd/even harmonics.
pub fn hum(len: usize, mains_hz: f32, amp: f32) -> Vec<f32> {
    let fs = SAMPLE_RATE as f32;
    (0..len)
        .map(|i| {
            let t = i as f32 / fs;
            let mut s = 0.0;
            for h in 1..=8 {
                s += (1.0 / h as f32) * (2.0 * PI * mains_hz * h as f32 * t).sin();
            }
            amp * s / 2.0
        })
        .collect()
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
