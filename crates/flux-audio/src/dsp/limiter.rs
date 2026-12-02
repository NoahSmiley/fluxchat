//! Zero-latency peak limiter.
//!
//! Same idea as WebRTC AGC2's limiter: because the engine works on whole
//! 10 ms frames, the envelope of every sub-frame is known before any gain is
//! applied. Gains are computed per sub-frame and linearly interpolated per
//! sample, and an envelope increase is moved one sub-frame earlier so the
//! interpolated gain is already down when a transient arrives. A final hard
//! clamp catches the rare peak that straddles a frame boundary.

use crate::frame::FRAME_SIZE;

const SUB_FRAMES: usize = 20;
const SUB_FRAME_LEN: usize = FRAME_SIZE / SUB_FRAMES; // 24 samples = 0.5 ms

#[derive(Clone, Copy, Debug)]
pub struct LimiterConfig {
    /// Output ceiling in dBFS.
    pub ceiling_dbfs: f32,
    /// Envelope release time constant in milliseconds.
    pub release_ms: f32,
}

impl Default for LimiterConfig {
    fn default() -> Self {
        Self {
            ceiling_dbfs: -1.0,
            release_ms: 60.0,
        }
    }
}

pub struct Limiter {
    ceiling: f32,
    release_coef: f32,
    envelope: f32,
    last_gain: f32,
    /// Lowest gain applied in the last frame (1.0 = untouched).
    pub last_min_gain: f32,
}

impl Limiter {
    pub fn new(config: LimiterConfig) -> Self {
        let sub_frames_per_sec = crate::frame::SAMPLE_RATE as f32 / SUB_FRAME_LEN as f32;
        let release_coef = (-1.0 / (config.release_ms.max(1.0) * 1e-3 * sub_frames_per_sec)).exp();
        Self {
            ceiling: 10f32.powf(config.ceiling_dbfs / 20.0),
            release_coef,
            envelope: 0.0,
            last_gain: 1.0,
            last_min_gain: 1.0,
        }
    }

    pub fn process(&mut self, frame: &mut [f32]) {
        debug_assert_eq!(frame.len(), FRAME_SIZE);
        let mut peaks = [0f32; SUB_FRAMES];
        for (i, chunk) in frame.chunks_exact(SUB_FRAME_LEN).enumerate() {
            peaks[i] = chunk.iter().fold(0f32, |m, &x| m.max(x.abs()));
        }
        // Instant attack, exponential release.
        let mut env = [0f32; SUB_FRAMES];
        let mut e = self.envelope;
        for i in 0..SUB_FRAMES {
            e = if peaks[i] > e {
                peaks[i]
            } else {
                e * self.release_coef + peaks[i] * (1.0 - self.release_coef)
            };
            env[i] = e;
        }
        self.envelope = e;
        // Pull envelope rises one sub-frame earlier (see module docs).
        for i in 0..SUB_FRAMES - 1 {
            if env[i] < env[i + 1] {
                env[i] = env[i + 1];
            }
        }
        let mut min_gain = 1.0f32;
        let mut g_prev = self.last_gain;
        for (i, chunk) in frame.chunks_exact_mut(SUB_FRAME_LEN).enumerate() {
            let g_target = if env[i] > self.ceiling {
                self.ceiling / env[i]
            } else {
                1.0
            };
            min_gain = min_gain.min(g_target);
            let step = (g_target - g_prev) / SUB_FRAME_LEN as f32;
            for (j, s) in chunk.iter_mut().enumerate() {
                let g = g_prev + step * (j + 1) as f32;
                *s = (*s * g).clamp(-self.ceiling, self.ceiling);
            }
            g_prev = g_target;
        }
        self.last_gain = g_prev;
        self.last_min_gain = min_gain;
    }

    pub fn reset(&mut self) {
        self.envelope = 0.0;
        self.last_gain = 1.0;
        self.last_min_gain = 1.0;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn limits_loud_and_passes_quiet() {
        let mut lim = Limiter::new(LimiterConfig::default());
        let ceiling = 10f32.powf(-1.0 / 20.0);
        let mut quiet = [0f32; FRAME_SIZE];
        for (i, s) in quiet.iter_mut().enumerate() {
            *s = 0.3 * (i as f32 * 0.05).sin();
        }
        let orig = quiet;
        lim.process(&mut quiet);
        assert_eq!(quiet, orig);
        for _ in 0..10 {
            let mut loud = [0f32; FRAME_SIZE];
            for (i, s) in loud.iter_mut().enumerate() {
                *s = 3.0 * (i as f32 * 0.05).sin();
            }
            lim.process(&mut loud);
            assert!(loud.iter().all(|x| x.abs() <= ceiling + 1e-6));
        }
    }
}
