//! Noise suppression: the [`NoiseSuppressor`] trait and the registry of
//! models selectable at runtime ([`NsModel`]). Every model runs on 10 ms
//! frames of 48 kHz mono `f32`.
//!
//! Building a model can take hundreds of milliseconds (graph optimization),
//! so [`NsModel::build`] is meant to run off the audio thread; the result is
//! handed to the engine, which warms it up and crossfades to it
//! ([`SuppressorSlot`]).

use std::fmt;
use std::path::{Path, PathBuf};
use std::str::FromStr;

use crate::frame::Frame;

mod deepfilter;
mod dpdfnet;
mod rnnoise;
mod switcher;
mod webrtc;

pub use switcher::{CrossfadeConfig, SuppressorSlot};

/// A streaming noise suppressor on 48 kHz mono 10 ms frames.
pub trait NoiseSuppressor: Send {
    /// Which registry entry this is.
    fn model(&self) -> NsModel;

    /// Algorithmic latency in samples at 48 kHz: output sample `n` carries
    /// the input content of sample `n - latency_samples()`.
    fn latency_samples(&self) -> usize;

    /// Denoises one frame in place.
    fn process_frame(&mut self, frame: &mut Frame);

    /// Frames a freshly built instance needs to run on a stream before its
    /// output reaches its steady level; 0 when it starts there. A switch to
    /// it keeps the model it replaces heard until then
    /// ([`SuppressorSlot::install`]). A model the stream starts with (a
    /// call, the mic test) is heard from its first frame: it removes noise
    /// from the start, and its speech is quieter than its steady level at
    /// first.
    fn settle_frames(&self) -> usize {
        0
    }

    /// Puts the model back into the state it was built in, for another
    /// stream (a model kept from the last call): nothing of the last stream
    /// is heard or carried over. Runs off the audio thread; may allocate.
    fn restart(&mut self) {}
}

/// The noise suppression models known to the engine.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum NsModel {
    /// No noise suppression (unity passthrough, zero latency).
    Off,
    /// WebRTC's classic statistical noise suppressor (APM, "moderate").
    WebRtc,
    /// RNNoise (Xiph), via the pure-Rust `nnnoiseless` port.
    RnNoise,
    /// DeepFilterNet3, full-band 48 kHz, via libDF + tract.
    DeepFilterNet3,
    /// DPDFNet-2 48 kHz "hr" (2 dual-path RNN blocks), ONNX via tract.
    DpdfNet2,
}

/// Where a model's weights come from.
#[derive(Clone, Copy, Debug)]
pub enum Weights {
    /// Nothing to load.
    None,
    /// Compiled into the binary by an upstream crate.
    Embedded,
    /// Loaded at runtime from `<models_dir>/<file>`; fetched once by
    /// `scripts/fetch-dpdfnet.sh` (never downloaded at runtime).
    File { file: &'static str, bytes: u64 },
}

/// Static facts about a model.
#[derive(Clone, Copy, Debug)]
pub struct ModelInfo {
    pub id: &'static str,
    pub weights: Weights,
    /// Algorithmic latency at 48 kHz; a built instance's
    /// [`NoiseSuppressor::latency_samples`] is authoritative.
    pub latency_samples: usize,
}

/// Options used when building models.
#[derive(Clone, Debug, Default)]
pub struct NsOptions {
    /// Directory holding file-based weights (`<dir>/dpdfnet/*.onnx`).
    /// Falls back to `$FLUX_AUDIO_MODELS_DIR`.
    pub models_dir: Option<PathBuf>,
}

impl NsOptions {
    pub fn models_dir(&self) -> Option<PathBuf> {
        self.models_dir
            .clone()
            .or_else(|| std::env::var_os("FLUX_AUDIO_MODELS_DIR").map(PathBuf::from))
    }
}

#[derive(Debug, thiserror::Error)]
pub enum NsError {
    #[error("model weights not found at {0} (run scripts/fetch-dpdfnet.sh)")]
    MissingWeights(PathBuf),
    #[error("no models directory configured (set NsOptions::models_dir or FLUX_AUDIO_MODELS_DIR)")]
    NoModelsDir,
    #[error("failed to load {model}: {message}")]
    Load {
        model: &'static str,
        message: String,
    },
}

/// RNNoise: 960-sample window, 480 hop, output lags one hop.
pub const RNNOISE_LATENCY: usize = 480;
/// DeepFilterNet3: (fft 960 - hop 480) + lookahead 2 x 480.
pub const DEEPFILTER_LATENCY: usize = 1440;
/// DPDFNet: causal 960/480 STFT (480) + 4 frames of model delay (1920).
pub const DPDFNET_LATENCY: usize = 2400;
/// WebRTC classic NS inside the APM (band-split filter bank + NS overlap).
pub const WEBRTC_NS_LATENCY: usize = webrtc::LATENCY;

impl NsModel {
    pub const ALL: [NsModel; 5] = [
        NsModel::Off,
        NsModel::WebRtc,
        NsModel::RnNoise,
        NsModel::DeepFilterNet3,
        NsModel::DpdfNet2,
    ];

    pub fn id(self) -> &'static str {
        self.info().id
    }

    pub fn info(self) -> ModelInfo {
        match self {
            NsModel::Off => ModelInfo {
                id: "off",
                weights: Weights::None,
                latency_samples: 0,
            },
            // WebRTC (BSD-3-Clause) through LiveKit's bindings (Apache-2.0).
            NsModel::WebRtc => ModelInfo {
                id: "webrtc",
                weights: Weights::None,
                latency_samples: WEBRTC_NS_LATENCY,
            },
            // BSD-3-Clause code and weights (weights.rnn, 87.5 KB, compiled
            // into the nnnoiseless crate).
            NsModel::RnNoise => ModelInfo {
                id: "rnnoise",
                weights: Weights::Embedded,
                latency_samples: RNNOISE_LATENCY,
            },
            // MIT OR Apache-2.0 code and weights (DeepFilterNet3_onnx.tar.gz,
            // 8 MB, embedded by libDF's default-model feature).
            NsModel::DeepFilterNet3 => ModelInfo {
                id: "deepfilternet3",
                weights: Weights::Embedded,
                latency_samples: DEEPFILTER_LATENCY,
            },
            // Apache-2.0 code and weights, from huggingface.co/Ceva-IP/DPDFNet
            // (onnx/).
            NsModel::DpdfNet2 => ModelInfo {
                id: "dpdfnet2",
                weights: Weights::File {
                    file: "dpdfnet/dpdfnet2_48khz_hr.onnx",
                    bytes: 10_493_337,
                },
                latency_samples: DPDFNET_LATENCY,
            },
        }
    }

    /// Path of the weights file for file-based models.
    pub fn weights_path(self, opts: &NsOptions) -> Option<PathBuf> {
        match self.info().weights {
            Weights::File { file, .. } => opts.models_dir().map(|d| d.join(file)),
            _ => None,
        }
    }

    /// For file-based models, whether the weights are present on disk.
    pub fn is_available(self, opts: &NsOptions) -> bool {
        match self.info().weights {
            Weights::File { .. } => self.weights_path(opts).is_some_and(|p| p.is_file()),
            _ => true,
        }
    }

    /// Instantiates the model. Can take hundreds of milliseconds for the
    /// neural models; call it off the audio thread.
    pub fn build(self, opts: &NsOptions) -> Result<Box<dyn NoiseSuppressor>, NsError> {
        Ok(match self {
            NsModel::Off => Box::new(Passthrough),
            NsModel::WebRtc => Box::new(webrtc::WebRtcNs::new()),
            NsModel::RnNoise => Box::new(rnnoise::RnNoise::new()),
            NsModel::DeepFilterNet3 => Box::new(deepfilter::DeepFilter::new()?),
            NsModel::DpdfNet2 => {
                let path = self.weights_path(opts).ok_or(NsError::NoModelsDir)?;
                if !path.is_file() {
                    return Err(NsError::MissingWeights(path));
                }
                Box::new(dpdfnet::DpdfNet::load(&path)?)
            }
        })
    }
}

impl fmt::Display for NsModel {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.id())
    }
}

impl FromStr for NsModel {
    type Err = String;
    fn from_str(s: &str) -> Result<Self, Self::Err> {
        let s = s.trim().to_ascii_lowercase();
        NsModel::ALL
            .into_iter()
            .find(|m| m.id() == s)
            .or(match s.as_str() {
                "none" => Some(NsModel::Off),
                "dfn3" | "deepfilter" | "deepfilternet" => Some(NsModel::DeepFilterNet3),
                _ => None,
            })
            .ok_or_else(|| format!("unknown model '{s}'"))
    }
}

/// [`NsModel::Off`].
pub struct Passthrough;

impl NoiseSuppressor for Passthrough {
    fn model(&self) -> NsModel {
        NsModel::Off
    }
    fn latency_samples(&self) -> usize {
        0
    }
    fn process_frame(&mut self, _frame: &mut Frame) {}
}

/// Moves a tract inference state between threads.
///
/// tract's `SimpleState` (and libDF's `DfTract`, which owns several) keep
/// intermediate tensors in `TValue::Var(Rc<Tensor>)`, which makes them
/// `!Send` even though nothing is shared: every `Rc` clone they create is
/// stored inside the same object and dropped by it, and none is handed out
/// (callers only get copies of the audio). A clone of such a state shares
/// those `Rc`s, so it is kept in the same suppressor as the original
/// (`DeepFilter`'s built copy). Moving the whole suppressor to the audio
/// thread therefore moves every handle at once, which is sound; what would
/// be unsound is using it from two threads at the same time, which `&mut`
/// access through the owning suppressor rules out.
pub(crate) struct SendCell<T>(pub T);

// SAFETY: see the type docs; the wrapped value is only accessed through
// `&mut self` of its single owner and never leaks an `Rc` clone.
unsafe impl<T> Send for SendCell<T> {}

/// Loads an ONNX file's metadata map (shared by the tract-based models).
pub(crate) fn onnx_metadata(
    path: &Path,
) -> Result<std::collections::HashMap<String, String>, String> {
    use tract_onnx::prelude::*;
    let proto = tract_onnx::onnx()
        .proto_model_for_path(path)
        .map_err(|e| e.to_string())?;
    Ok(proto
        .metadata_props
        .iter()
        .map(|p| (p.key.clone(), p.value.clone()))
        .collect())
}
