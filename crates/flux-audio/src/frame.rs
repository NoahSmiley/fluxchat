//! Signal format and framing primitives.
//!
//! Everything in the engine runs on 48 kHz mono `f32` in `[-1, 1]`, in 10 ms
//! frames of 480 samples: the native format of WebRTC's audio pipeline and
//! of Opus. Devices rarely deliver exactly 480 samples per callback, so
//! [`FrameAssembler`] turns arbitrary chunks into frames without allocating.

/// Engine sample rate in Hz.
pub const SAMPLE_RATE: u32 = 48_000;
/// Samples per 10 ms frame at [`SAMPLE_RATE`].
pub const FRAME_SIZE: usize = 480;
/// Frame duration in milliseconds.
pub const FRAME_MS: f32 = 10.0;

/// One 10 ms mono frame.
pub type Frame = [f32; FRAME_SIZE];

/// Converts a sample count at 48 kHz to milliseconds.
pub fn samples_to_ms(samples: usize) -> f32 {
    samples as f32 * 1000.0 / SAMPLE_RATE as f32
}

/// Replaces NaN/inf with silence and clamps runaway values. Device drivers
/// and decoders occasionally emit garbage; neural models must never see it.
#[inline]
pub fn sanitize(frame: &mut [f32]) {
    for s in frame.iter_mut() {
        if !s.is_finite() {
            *s = 0.0;
        } else {
            *s = s.clamp(-4.0, 4.0);
        }
    }
}

/// `f32` in `[-1, 1]` to `i16` with rounding and saturation.
#[inline]
pub fn f32_to_i16(x: f32) -> i16 {
    let v = (x * 32768.0).round();
    v.clamp(-32768.0, 32767.0) as i16
}

/// `i16` to `f32` in `[-1, 1)`.
#[inline]
pub fn i16_to_f32(x: i16) -> f32 {
    x as f32 / 32768.0
}

/// Collects arbitrarily sized chunks of samples into complete 10 ms frames.
#[derive(Clone)]
pub struct FrameAssembler {
    buf: Frame,
    filled: usize,
}

impl Default for FrameAssembler {
    fn default() -> Self {
        Self::new()
    }
}

impl FrameAssembler {
    pub fn new() -> Self {
        Self {
            buf: [0.0; FRAME_SIZE],
            filled: 0,
        }
    }

    /// Samples waiting for the next complete frame.
    pub fn pending(&self) -> usize {
        self.filled
    }

    /// Appends `samples`, calling `on_frame` for every frame completed.
    pub fn push(&mut self, mut samples: &[f32], mut on_frame: impl FnMut(&mut Frame)) {
        while !samples.is_empty() {
            let take = (FRAME_SIZE - self.filled).min(samples.len());
            self.buf[self.filled..self.filled + take].copy_from_slice(&samples[..take]);
            self.filled += take;
            samples = &samples[take..];
            if self.filled == FRAME_SIZE {
                on_frame(&mut self.buf);
                self.filled = 0;
            }
        }
    }

    pub fn clear(&mut self) {
        self.filled = 0;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn i16_roundtrip_is_exact() {
        for v in [-32768i16, -1, 0, 1, 12345, 32767] {
            assert_eq!(f32_to_i16(i16_to_f32(v)), v);
        }
        assert_eq!(f32_to_i16(2.0), 32767);
        assert_eq!(f32_to_i16(-2.0), -32768);
    }
}
