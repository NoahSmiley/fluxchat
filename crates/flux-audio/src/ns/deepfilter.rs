//! DeepFilterNet3 through libDF (`deep_filter` crate, `DfTract`): the
//! official Rust runtime, full-band 48 kHz, 480-sample hop, model embedded
//! in the binary by libDF's `default-model` feature.

use df::tract::{DfParams, DfTract, RuntimeParams};
use ndarray::Array2;

use super::{NoiseSuppressor, NsError, NsModel, SendCell};
use crate::frame::{Frame, FRAME_SIZE, SAMPLE_RATE};

pub struct DeepFilter {
    df: SendCell<DfTract>,
    noisy: Array2<f32>,
    enhanced: Array2<f32>,
    attenuation_limit_db: Option<f32>,
    latency: usize,
    errors: u64,
}

impl DeepFilter {
    pub fn new(attenuation_limit_db: Option<f32>) -> Result<Self, NsError> {
        // Stage thresholds of the official `deep-filter` CLI (-15/35/35 dB
        // local SNR); the library default (-10/30/20) skips the deep
        // filtering stage on many speech frames.
        let mut params = RuntimeParams::default_with_ch(1).with_thresholds(-15.0, 35.0, 35.0);
        if let Some(db) = attenuation_limit_db {
            params = params.with_atten_lim(db);
        }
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
            df: SendCell(df),
            noisy: Array2::zeros((1, FRAME_SIZE)),
            enhanced: Array2::zeros((1, FRAME_SIZE)),
            attenuation_limit_db,
            latency,
            errors: 0,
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

    fn process_frame(&mut self, frame: &mut Frame) {
        self.noisy
            .as_slice_mut()
            .expect("contiguous")
            .copy_from_slice(frame);
        match self
            .df
            .0
            .process(self.noisy.view(), self.enhanced.view_mut())
        {
            Ok(_lsnr) => {
                frame.copy_from_slice(self.enhanced.as_slice().expect("contiguous"));
            }
            Err(_) => self.errors += 1,
        }
    }

    fn reset(&mut self) {
        if let Ok(fresh) = Self::new(self.attenuation_limit_db) {
            *self = fresh;
        }
    }
}
