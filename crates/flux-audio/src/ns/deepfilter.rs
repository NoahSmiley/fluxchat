//! DeepFilterNet3 through libDF (`deep_filter` crate, `DfTract`): the
//! official Rust runtime, full-band 48 kHz, 480-sample hop, model embedded
//! in the binary by libDF's `default-model` feature.

use df::tract::{DfParams, DfTract, RuntimeParams};
use ndarray::Array2;

use super::{NoiseSuppressor, NsError, NsModel, SendCell};
use crate::frame::{Frame, FRAME_SIZE, SAMPLE_RATE};

/// Frames a fresh model needs before its output reaches its steady level
/// (3 s): it takes speech for noise until its recurrent layers have settled
/// on the stream. On the DNS5 headset clips its speech is 17 to 32 dB under
/// its steady level in the first 300 ms and still 1.5 to 2 dB under at 1 s;
/// from 3 s on the median window is within 0.3 dB.
const SETTLE_FRAMES: usize = 300;

pub struct DeepFilter {
    df: SendCell<DfTract>,
    /// The model as built, to start another stream from ([`restart`]):
    /// libDF cannot reset its recurrent state and delay lines in place.
    ///
    /// [`restart`]: NoiseSuppressor::restart
    built: SendCell<DfTract>,
    noisy: Array2<f32>,
    enhanced: Array2<f32>,
    latency: usize,
}

impl DeepFilter {
    pub fn new() -> Result<Self, NsError> {
        // Stage thresholds of the official `deep-filter` CLI (-15/35/35 dB
        // local SNR); the library default (-10/30/20) skips the deep
        // filtering stage on many speech frames. No attenuation limit.
        let params = RuntimeParams::default_with_ch(1).with_thresholds(-15.0, 35.0, 35.0);
        let df = DfTract::new(DfParams::default(), &params).map_err(|e| NsError::Load {
            model: "DeepFilterNet3",
            message: e.to_string(),
        })?;
        if df.sr != SAMPLE_RATE as usize || df.hop_size != FRAME_SIZE {
            return Err(NsError::Load {
                model: "DeepFilterNet3",
                message: format!(
                    "unexpected model framing: {} Hz, hop {}",
                    df.sr, df.hop_size
                ),
            });
        }
        // Causal STFT overlap plus the model's lookahead frames.
        let latency = df.fft_size - df.hop_size + df.lookahead * df.hop_size;
        Ok(Self {
            built: SendCell(df.clone()),
            df: SendCell(df),
            noisy: Array2::zeros((1, FRAME_SIZE)),
            enhanced: Array2::zeros((1, FRAME_SIZE)),
            latency,
        })
    }
}

impl NoiseSuppressor for DeepFilter {
    fn model(&self) -> NsModel {
        NsModel::DeepFilterNet3
    }

    fn latency_samples(&self) -> usize {
        self.latency
    }

    fn settle_frames(&self) -> usize {
        SETTLE_FRAMES
    }

    fn restart(&mut self) {
        // The clone shares tract's `Rc` tensors with `built`; both stay in
        // this object (see `SendCell`).
        self.df = SendCell(self.built.0.clone());
    }

    fn process_frame(&mut self, frame: &mut Frame) {
        self.noisy
            .as_slice_mut()
            .expect("contiguous")
            .copy_from_slice(frame);
        // On an error the frame passes through unprocessed.
        if self
            .df
            .0
            .process(self.noisy.view(), self.enhanced.view_mut())
            .is_ok()
        {
            frame.copy_from_slice(self.enhanced.as_slice().expect("contiguous"));
        }
    }
}
