//! Runs a model with any hop size and any sample rate of the form
//! `48 kHz / M` inside the 48 kHz / 480-sample engine.
//!
//! ```text
//! 480 @ 48k -> [decimate by M] -> 480/M @ 48k/M -> [re-block to hop] -> model
//!           <- [interpolate x M] <-               <- [re-block back] <-
//! ```
//!
//! Latency (48 kHz samples) = decimator delay + interpolator delay
//! + M x (re-blocking delay + model latency).

use super::{NoiseSuppressor, NsModel};
use crate::dsp::resample::{Decimator, Interpolator};
use crate::frame::{Frame, HopAdapter, FRAME_SIZE, SAMPLE_RATE};

/// A model in its native framing: `hop_size()` samples in, `hop_size()`
/// samples out, at `sample_rate()`.
pub trait NativeModel: Send {
    fn model(&self) -> NsModel;
    fn sample_rate(&self) -> u32;
    fn hop_size(&self) -> usize;
    /// Algorithmic latency in native samples.
    fn latency(&self) -> usize;
    fn process_hop(&mut self, input: &[f32], output: &mut [f32]);
    fn reset(&mut self);
    fn speech_probability(&self) -> Option<f32> {
        None
    }
}

struct Resampling {
    down: Decimator,
    up: Interpolator,
    low: Vec<f32>,
}

/// Wraps a [`NativeModel`] as a [`NoiseSuppressor`].
pub struct ModelAdapter<M: NativeModel> {
    model: M,
    blocks: HopAdapter,
    resampling: Option<Resampling>,
    latency: usize,
}

impl<M: NativeModel> ModelAdapter<M> {
    pub fn new(model: M) -> Self {
        let sr = model.sample_rate();
        assert!(
            sr > 0 && SAMPLE_RATE.is_multiple_of(sr),
            "model rate {sr} must divide {SAMPLE_RATE}"
        );
        let factor = (SAMPLE_RATE / sr) as usize;
        assert!(
            FRAME_SIZE.is_multiple_of(factor),
            "frame size must be divisible by the rate factor"
        );
        let low_frame = FRAME_SIZE / factor;
        let blocks = HopAdapter::new(low_frame, model.hop_size());
        let (resampling, resample_delay) = if factor == 1 {
            (None, 0)
        } else {
            let down = Decimator::new(factor);
            let up = Interpolator::new(factor);
            let delay = down.delay() + up.delay();
            (
                Some(Resampling {
                    down,
                    up,
                    low: vec![0.0; low_frame],
                }),
                delay,
            )
        };
        let latency = resample_delay + factor * (blocks.delay() + model.latency());
        Self {
            model,
            blocks,
            resampling,
            latency,
        }
    }

    pub fn inner(&self) -> &M {
        &self.model
    }
}

impl<M: NativeModel> NoiseSuppressor for ModelAdapter<M> {
    fn model(&self) -> NsModel {
        self.model.model()
    }

    fn latency_samples(&self) -> usize {
        self.latency
    }

    fn process_frame(&mut self, frame: &mut Frame) {
        let Self {
            model,
            blocks,
            resampling,
            ..
        } = self;
        match resampling {
            None => blocks.process(frame, |i, o| model.process_hop(i, o)),
            Some(r) => {
                r.down.process(frame, &mut r.low);
                blocks.process(&mut r.low, |i, o| model.process_hop(i, o));
                r.up.process(&r.low, frame);
            }
        }
    }

    fn speech_probability(&self) -> Option<f32> {
        self.model.speech_probability()
    }

    fn reset(&mut self) {
        self.model.reset();
        self.blocks.reset();
        if let Some(r) = &mut self.resampling {
            r.down.reset();
            r.up.reset();
        }
    }
}
