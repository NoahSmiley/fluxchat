//! What is heard while a noise model warms up.
//!
//! A neural model that has not heard the stream yet starts far too quiet:
//! its running feature normalization and recurrent state settle on the first
//! seconds of audio, and until then it takes speech for noise (on the DNS5
//! headset clips a fresh DPDFNet-2 is 14 to 26 dB under its steady level in
//! the first 300 ms, much worse on some clips, and DeepFilterNet3 18 to 32 dB
//! under it). So the engine does not play it then: RNNoise, which is at its
//! steady level from its first frame, carries the audio while the model runs
//! on the same input in the background, and the output crossfades to the
//! model once it has settled ([`super::SuppressorSlot::warming`]). Against
//! the model's steady state RNNoise keeps the speech level (within 1 dB on
//! every clip's first word) and lets more noise through.
//!
//! The stand-in is delayed to the model's latency, so the crossfade joins
//! two time-aligned signals and the call's delay does not change when the
//! model takes over.

use super::rnnoise::RnNoise;
use super::{NoiseSuppressor, NsModel, RNNOISE_LATENCY};
use crate::frame::Frame;

pub struct StandIn {
    ns: RnNoise,
    /// The model it stands in for: what the engine reports as running.
    model: NsModel,
    latency: usize,
    /// Delay line from RNNoise's latency to the model's.
    delay: Vec<f32>,
    pos: usize,
}

impl StandIn {
    /// A stand-in for `model`, with its latency. Allocates: build it off
    /// the audio thread.
    pub fn new(model: &dyn NoiseSuppressor) -> Self {
        let latency = model.latency_samples();
        Self {
            ns: RnNoise::new(),
            model: model.model(),
            latency,
            delay: vec![0.0; latency.saturating_sub(RNNOISE_LATENCY)],
            pos: 0,
        }
    }
}

impl NoiseSuppressor for StandIn {
    fn model(&self) -> NsModel {
        self.model
    }

    fn latency_samples(&self) -> usize {
        self.latency.max(RNNOISE_LATENCY)
    }

    fn process_frame(&mut self, frame: &mut Frame) {
        self.ns.process_frame(frame);
        if self.delay.is_empty() {
            return;
        }
        for s in frame.iter_mut() {
            std::mem::swap(s, &mut self.delay[self.pos]);
            self.pos += 1;
            if self.pos == self.delay.len() {
                self.pos = 0;
            }
        }
    }
}
