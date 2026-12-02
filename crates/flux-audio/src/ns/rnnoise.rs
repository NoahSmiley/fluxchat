//! RNNoise via `nnnoiseless` (pure Rust port of Xiph's RNNoise, weights
//! compiled in). Native 48 kHz, 480-sample frames, input in 16-bit scale.

use nnnoiseless::DenoiseState;

use super::{NoiseSuppressor, NsModel, RNNOISE_LATENCY};
use crate::frame::{Frame, FRAME_SIZE};

pub struct RnNoise {
    state: Box<DenoiseState<'static>>,
    input: Frame,
    vad: f32,
}

impl RnNoise {
    pub fn new() -> Self {
        debug_assert_eq!(DenoiseState::FRAME_SIZE, FRAME_SIZE);
        Self {
            state: DenoiseState::new(),
            input: [0.0; FRAME_SIZE],
            vad: 0.0,
        }
    }
}

impl NoiseSuppressor for RnNoise {
    fn model(&self) -> NsModel {
        NsModel::RnNoise
    }

    fn latency_samples(&self) -> usize {
        RNNOISE_LATENCY
    }

    fn process_frame(&mut self, frame: &mut Frame) {
        for (dst, &src) in self.input.iter_mut().zip(frame.iter()) {
            *dst = src * 32768.0;
        }
        self.vad = self.state.process_frame(&mut frame[..], &self.input);
        for s in frame.iter_mut() {
            *s *= 1.0 / 32768.0;
        }
    }

    fn speech_probability(&self) -> Option<f32> {
        Some(self.vad)
    }

    fn reset(&mut self) {
        *self = Self::new();
    }
}
