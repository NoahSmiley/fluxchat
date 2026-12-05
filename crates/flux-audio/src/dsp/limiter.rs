//! Zero-latency peak limiter, in the manner of WebRTC AGC2's limiter: the capture chain's last
//! stage and the playout's.
//!
//! Each block's envelope is known before any gain is applied: the block is cut into 0.5 ms
//! sub-blocks whose peaks drive an envelope (instant attack, exponential release), a rise is
//! moved one sub-block earlier so the gain is already down when a transient arrives, and the gain
//! is interpolated linearly from sample to sample between sub-blocks. It never steps. A final
//! clamp catches the rare peak that straddles a block boundary. While the signal stays under the
//! ceiling and the gain is back at unity a block passes untouched, which is nearly always.

use crate::frame::SAMPLE_RATE;

/// Sub-block length: 0.5 ms.
const SUB: usize = 24;

pub struct Limiter {
    ceiling: f32,
    /// Samples are clamped to +-this after the gain.
    clamp: f32,
    /// Envelope release per sub-block.
    release: f32,
    env: f32,
    /// Gain at the end of the last block.
    gain: f32,
    /// Per sub-block: the peak, then the envelope.
    peaks: Box<[f32]>,
}

impl Limiter {
    /// `ceiling` and `clamp` are linear, `release_s` the envelope's release time constant,
    /// `max_block` the longest block [`Self::process`] will see.
    pub fn new(ceiling: f32, clamp: f32, release_s: f32, max_block: usize) -> Self {
        let subs_per_s = SAMPLE_RATE as f32 / SUB as f32;
        Self {
            ceiling,
            clamp,
            release: (-1.0 / (release_s.max(1e-3) * subs_per_s)).exp(),
            env: 0.0,
            gain: 1.0,
            peaks: vec![0.0; max_block.div_ceil(SUB) + 1].into_boxed_slice(),
        }
    }

    /// Limits `block` and applies the same gains to `also` (the playout's echo reference, which
    /// must stay exactly what is played; empty for none). Returns false when the block passed
    /// untouched.
    pub fn process(&mut self, block: &mut [f32], also: &mut [f32]) -> bool {
        let n = block.len().min((self.peaks.len() - 1) * SUB);
        let subs = n.div_ceil(SUB);
        let mut block_peak = 0.0f32;
        for (k, chunk) in block[..n].chunks(SUB).enumerate() {
            let p = chunk.iter().fold(0.0f32, |m, &x| m.max(x.abs()));
            self.peaks[k] = p;
            block_peak = block_peak.max(p);
        }
        if block_peak <= self.ceiling && self.gain >= 1.0 && self.env <= self.ceiling {
            // The envelope only matters above the ceiling.
            self.env = self.env.max(block_peak);
            return false;
        }
        let mut e = self.env;
        for p in self.peaks[..subs].iter_mut() {
            e = if *p > e {
                *p
            } else {
                e * self.release + *p * (1.0 - self.release)
            };
            *p = e;
        }
        self.env = e;
        // Pull rises one sub-block earlier.
        for k in 0..subs.saturating_sub(1) {
            if self.peaks[k] < self.peaks[k + 1] {
                self.peaks[k] = self.peaks[k + 1];
            }
        }
        let with_also = !also.is_empty();
        let mut g_prev = self.gain;
        let mut i = 0;
        for &env in &self.peaks[..subs] {
            let target = if env > self.ceiling {
                self.ceiling / env
            } else {
                1.0
            };
            let len = SUB.min(n - i);
            let step = (target - g_prev) / len as f32;
            for j in 0..len {
                let g = g_prev + step * (j + 1) as f32;
                block[i + j] = (block[i + j] * g).clamp(-self.clamp, self.clamp);
                if with_also {
                    also[i + j] = (also[i + j] * g).clamp(-self.clamp, self.clamp);
                }
            }
            i += len;
            g_prev = target;
        }
        self.gain = g_prev;
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quiet_audio_passes_untouched() {
        let mut l = Limiter::new(0.977, 1.0, 0.25, 480);
        let mut x: Vec<f32> = (0..480).map(|i| 0.5 * (i as f32 * 0.05).sin()).collect();
        let orig = x.clone();
        let mut y = x.clone();
        assert!(!l.process(&mut x, &mut y));
        assert_eq!(x, orig);
    }

    #[test]
    fn limits_without_steps_and_recovers_smoothly() {
        let mut l = Limiter::new(0.977, 1.0, 0.25, 480);
        // The capture chain's: clamped at its ceiling.
        let mut capture = Limiter::new(0.891, 0.891, 0.06, 480);
        let tone = |amp: f32, n: usize, phase: usize| -> Vec<f32> {
            (0..n)
                .map(|i| {
                    amp * (2.0 * std::f32::consts::PI * 440.0 * (phase + i) as f32 / 48_000.0).sin()
                })
                .collect()
        };
        let mut out = Vec::new();
        let mut gains = Vec::new();
        for b in 0..60 {
            // 100 ms quiet, 200 ms twice too loud, then quiet again.
            let amp = if (10..30).contains(&b) { 2.0 } else { 0.5 };
            let mut x = tone(amp, 480, b * 480);
            let mut y = x.clone();
            let mut z = x.clone();
            l.process(&mut x, &mut y);
            assert_eq!(x, y);
            capture.process(&mut z, &mut []);
            assert!(z.iter().all(|v| v.abs() <= 0.891));
            out.extend_from_slice(&x);
            gains.push(l.gain);
        }
        // Under the ceiling, except the first sub-block of the sudden
        // onset, which the final clamp keeps within full scale.
        assert!(out.iter().all(|v| v.abs() <= 1.0));
        assert!(out[10 * 480 + SUB..]
            .iter()
            .all(|v| v.abs() <= 0.977 + 1e-3));
        // Release: the gain climbs back gradually, never jumping.
        let max_jump = gains[30..]
            .windows(2)
            .map(|w| (w[1] - w[0]).abs())
            .fold(0.0, f32::max);
        assert!(max_jump < 0.05, "gain jumped {max_jump}");
        // No discontinuity: steps stay within the loud input's own.
        let input_step = 2.0 * 2.0 * std::f32::consts::PI * 440.0 / 48_000.0;
        let max_step = out
            .windows(2)
            .map(|w| (w[1] - w[0]).abs())
            .fold(0.0, f32::max);
        assert!(max_step < 1.5 * input_step, "{max_step}");
    }
}
