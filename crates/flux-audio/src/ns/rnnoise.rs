//! RNNoise via `nnnoiseless` (pure Rust port of Xiph's RNNoise, weights
//! compiled in). Native 48 kHz, 480-sample frames, input in 16-bit scale.

use nnnoiseless::DenoiseState;

use super::{NoiseSuppressor, NsModel, RNNOISE_LATENCY};
use crate::frame::{Frame, FRAME_SIZE};

pub struct RnNoise {
    state: Box<DenoiseState<'static>>,
    input: Frame,
}

impl RnNoise {
    pub fn new() -> Self {
        debug_assert_eq!(DenoiseState::FRAME_SIZE, FRAME_SIZE);
        Self {
            state: DenoiseState::new(),
            input: [0.0; FRAME_SIZE],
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

    fn restart(&mut self) {
        *self = Self::new();
    }

    fn process_frame(&mut self, frame: &mut Frame) {
        for (dst, &src) in self.input.iter_mut().zip(frame.iter()) {
            *dst = src * 32768.0;
        }
        self.state.process_frame(&mut frame[..], &self.input);
        for s in frame.iter_mut() {
            *s *= 1.0 / 32768.0;
        }
    }
}
