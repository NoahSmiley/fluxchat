//! WebRTC's classic noise suppressor, as a dedicated NS-only APM instance.

use super::{NoiseSuppressor, NsModel};
use crate::apm::{Apm, ApmConfig};
use crate::frame::Frame;

/// The APM's 48 kHz three-band filter bank (~46 samples) plus the
/// suppressor's 96-sample overlap at the 16 kHz band rate (288), measured
/// from the phase slope of the transfer function and checked by the tests.
pub(super) const LATENCY: usize = 334;

pub struct WebRtcNs {
    apm: Apm,
}

impl WebRtcNs {
    pub fn new() -> Self {
        Self {
            apm: Apm::new(ApmConfig {
                noise_suppression: true,
                ..Default::default()
            }),
        }
    }
}

impl NoiseSuppressor for WebRtcNs {
    fn model(&self) -> NsModel {
        NsModel::WebRtc
    }

    fn latency_samples(&self) -> usize {
        LATENCY
    }

    fn restart(&mut self) {
        *self = Self::new();
    }

    fn process_frame(&mut self, frame: &mut Frame) {
        self.apm.process_capture(frame);
    }
}
