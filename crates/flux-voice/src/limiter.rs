//! The playout's output limiter, in the manner of WebRTC AGC2's limiter.
//!
//! Each block's envelope is known before any gain is applied: the block is
//! cut into 0.5 ms sub-blocks whose peaks drive an envelope (instant attack,
//! exponential release), a rise is moved one sub-block earlier so the gain
//! is already down when a transient arrives, and the gain is interpolated
//! linearly from sample to sample between sub-blocks. It never steps. When
//! the mix stays under the ceiling and the gain is back at unity the block
//! passes untouched (bypass), which is nearly always for a voice call.

const SUB: usize = 24;

pub struct OutputLimiter {
    ceiling: f32,
    /// Envelope release per sub-block.
    release: f32,
    env: f32,
    /// Gain at the end of the last block.
    gain: f32,
    peaks: Box<[f32]>,
}

impl OutputLimiter {
    /// `ceiling` is linear, `release_s` the envelope's release time
    /// constant, `max_block` the longest block `process` will see.
    pub fn new(ceiling: f32, release_s: f32, rate: u32, max_block: usize) -> Self {
        let subs_per_s = rate as f32 / SUB as f32;
        Self {
            ceiling,
            release: (-1.0 / (release_s.max(1e-3) * subs_per_s)).exp(),
            env: 0.0,
            gain: 1.0,
            peaks: vec![0.0; max_block.div_ceil(SUB) + 1].into_boxed_slice(),
        }
    }

    /// The gain applied at the end of the last block (1 when idle).
    #[cfg(test)]
    pub fn gain(&self) -> f32 {
        self.gain
    }

    /// Limits `mix` and applies the same gain to `also` (the echo
    /// reference, which must stay exactly what is played). Returns false
    /// when the block passed untouched.
    pub fn process(&mut self, mix: &mut [f32], also: &mut [f32]) -> bool {
        let n = mix.len().min(also.len()).min((self.peaks.len() - 1) * SUB);
        let subs = n.div_ceil(SUB);
        let mut block_peak = 0.0f32;
        for (k, chunk) in mix[..n].chunks(SUB).enumerate() {
            let p = chunk.iter().fold(0.0f32, |m, &x| m.max(x.abs()));
            self.peaks[k] = p;
            block_peak = block_peak.max(p);
        }
        if block_peak <= self.ceiling && self.gain >= 1.0 && self.env <= self.ceiling {
            // Bypass. The envelope only matters above the ceiling.
            self.env = self.env.max(block_peak);
            return false;
        }
        // Envelope per sub-block: instant attack, exponential release.
        let mut e = self.env;
        for k in 0..subs {
            let p = self.peaks[k];
            e = if p > e {
                p
            } else {
                e * self.release + p * (1.0 - self.release)
            };
            self.peaks[k] = e;
        }
        self.env = e;
        // Pull rises one sub-block earlier.
        for k in 0..subs.saturating_sub(1) {
            if self.peaks[k] < self.peaks[k + 1] {
                self.peaks[k] = self.peaks[k + 1];
            }
        }
        let mut g_prev = self.gain;
        let mut i = 0;
        for k in 0..subs {
            let env = self.peaks[k];
            let target = if env > self.ceiling {
                self.ceiling / env
            } else {
                1.0
            };
            let len = SUB.min(n - i);
            let step = (target - g_prev) / len as f32;
            for j in 0..len {
                let g = g_prev + step * (j + 1) as f32;
                mix[i + j] = (mix[i + j] * g).clamp(-1.0, 1.0);
                also[i + j] = (also[i + j] * g).clamp(-1.0, 1.0);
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
        let mut l = OutputLimiter::new(0.977, 0.25, 48_000, 480);
        let mut x: Vec<f32> = (0..480).map(|i| 0.5 * (i as f32 * 0.05).sin()).collect();
        let orig = x.clone();
        let mut y = x.clone();
        assert!(!l.process(&mut x, &mut y));
        assert_eq!(x, orig);
    }

    #[test]
    fn limits_without_steps_and_recovers_smoothly() {
        let mut l = OutputLimiter::new(0.977, 0.25, 48_000, 480);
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
            l.process(&mut x, &mut y);
            assert_eq!(x, y);
            out.extend_from_slice(&x);
            gains.push(l.gain());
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
