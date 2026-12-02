//! Signal format and framing primitives.
//!
//! Everything in the engine runs on 48 kHz mono `f32` in `[-1, 1]`, in 10 ms
//! frames of 480 samples: the native format of WebRTC's audio pipeline and
//! of Opus. Devices rarely deliver exactly 480 samples per callback, so
//! [`FrameAssembler`] turns arbitrary chunks into frames and [`SampleFifo`]
//! turns frames back into arbitrary chunks. Neither allocates after
//! construction.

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

/// Fixed-capacity FIFO of samples (single-threaded ring buffer).
#[derive(Clone)]
pub struct SampleFifo {
    buf: Vec<f32>,
    read: usize,
    len: usize,
}

impl SampleFifo {
    pub fn with_capacity(capacity: usize) -> Self {
        Self {
            buf: vec![0.0; capacity.max(1)],
            read: 0,
            len: 0,
        }
    }

    pub fn len(&self) -> usize {
        self.len
    }

    pub fn is_empty(&self) -> bool {
        self.len == 0
    }

    pub fn capacity(&self) -> usize {
        self.buf.len()
    }

    pub fn clear(&mut self) {
        self.read = 0;
        self.len = 0;
    }

    /// Appends samples. Panics if capacity would be exceeded: callers size
    /// the FIFO from known frame/hop sizes, so overflow is a logic error.
    pub fn push(&mut self, samples: &[f32]) {
        assert!(
            self.len + samples.len() <= self.buf.len(),
            "SampleFifo overflow"
        );
        let cap = self.buf.len();
        let mut write = (self.read + self.len) % cap;
        for &s in samples {
            self.buf[write] = s;
            write += 1;
            if write == cap {
                write = 0;
            }
        }
        self.len += samples.len();
    }

    /// Appends `n` zeros.
    pub fn push_zeros(&mut self, n: usize) {
        assert!(self.len + n <= self.buf.len(), "SampleFifo overflow");
        let cap = self.buf.len();
        let mut write = (self.read + self.len) % cap;
        for _ in 0..n {
            self.buf[write] = 0.0;
            write += 1;
            if write == cap {
                write = 0;
            }
        }
        self.len += n;
    }

    /// Removes `out.len()` samples into `out`. Panics on underflow.
    pub fn pop(&mut self, out: &mut [f32]) {
        assert!(out.len() <= self.len, "SampleFifo underflow");
        let cap = self.buf.len();
        for o in out.iter_mut() {
            *o = self.buf[self.read];
            self.read += 1;
            if self.read == cap {
                self.read = 0;
            }
        }
        self.len -= out.len();
    }
}

fn gcd(mut a: usize, mut b: usize) -> usize {
    while b != 0 {
        let t = a % b;
        a = b;
        b = t;
    }
    a
}

/// Re-blocks a stream of `frame`-sized blocks into `hop`-sized blocks for a
/// model and back, at constant latency.
///
/// After `k` input frames only `floor(k * frame / hop) * hop` samples can
/// have been processed, so the output must trail the input by the largest
/// possible remainder: `hop - gcd(frame, hop)` samples. The output FIFO is
/// primed with exactly that many zeros, which makes the added latency
/// constant and exact.
pub struct HopAdapter {
    frame: usize,
    hop: usize,
    delay: usize,
    input: SampleFifo,
    output: SampleFifo,
    hop_in: Vec<f32>,
    hop_out: Vec<f32>,
}

impl HopAdapter {
    pub fn new(frame: usize, hop: usize) -> Self {
        assert!(frame > 0 && hop > 0);
        let delay = hop - gcd(frame, hop);
        let cap = frame + 2 * hop + delay;
        let mut output = SampleFifo::with_capacity(cap);
        output.push_zeros(delay);
        Self {
            frame,
            hop,
            delay,
            input: SampleFifo::with_capacity(cap),
            output,
            hop_in: vec![0.0; hop],
            hop_out: vec![0.0; hop],
        }
    }

    /// Latency added by re-blocking, in samples.
    pub fn delay(&self) -> usize {
        self.delay
    }

    pub fn hop(&self) -> usize {
        self.hop
    }

    /// Processes one frame in place. `process_hop(input, output)` is called
    /// zero or more times with exactly `hop` samples.
    pub fn process(&mut self, frame: &mut [f32], mut process_hop: impl FnMut(&[f32], &mut [f32])) {
        debug_assert_eq!(frame.len(), self.frame);
        self.input.push(frame);
        while self.input.len() >= self.hop {
            self.input.pop(&mut self.hop_in);
            process_hop(&self.hop_in, &mut self.hop_out);
            self.output.push(&self.hop_out);
        }
        self.output.pop(frame);
    }

    pub fn reset(&mut self) {
        self.input.clear();
        self.output.clear();
        self.output.push_zeros(self.delay);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hop_adapter_delay_matches_theory() {
        assert_eq!(HopAdapter::new(480, 480).delay(), 0);
        assert_eq!(HopAdapter::new(480, 320).delay(), 160);
        assert_eq!(HopAdapter::new(480, 512).delay(), 480);
        assert_eq!(HopAdapter::new(480, 160).delay(), 0);
        assert_eq!(HopAdapter::new(160, 256).delay(), 224);
    }

    #[test]
    fn i16_roundtrip_is_exact() {
        for v in [-32768i16, -1, 0, 1, 12345, 32767] {
            assert_eq!(f32_to_i16(i16_to_f32(v)), v);
        }
        assert_eq!(f32_to_i16(2.0), 32767);
        assert_eq!(f32_to_i16(-2.0), -32768);
    }
}
