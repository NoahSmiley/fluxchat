//! The noise models the app offers, with what each costs.

use flux_audio::ns::{NsOptions, Weights};
use flux_audio::NsModel;
use serde::Serialize;

/// Models offered in settings, in menu order. FastEnhancer is left out (it
/// damages clean speech) and DPDFNet-8 too (slower than real time).
pub const OFFERED: [NsModel; 5] = [
    NsModel::DpdfNet2,
    NsModel::DeepFilterNet3,
    NsModel::RnNoise,
    NsModel::WebRtc,
    NsModel::Off,
];

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelEntry {
    pub id: &'static str,
    pub name: &'static str,
    /// Algorithmic delay the model adds, ms.
    pub latency_ms: f32,
    /// Mean processing time per 10 ms frame measured with flux-audio-bench
    /// on an Apple M4 Pro (one thread). The live figure for this machine is
    /// in the stats (`processMs`).
    pub cpu_ms: f32,
    /// One line for the settings menu.
    pub description: &'static str,
    /// Compiled in and, for file-based weights, the file is present.
    pub available: bool,
    pub is_default: bool,
    /// The light model the default falls back to on slow computers.
    pub is_light: bool,
    /// Why it is unavailable, or a short note.
    pub note: Option<String>,
}

/// Bench reference: mean ms per 10 ms frame, and a description. DNSMOS OVRL
/// of the full capture chain on the 38 DNS5 headset clips: DPDFNet-2 2.63
/// (typing 2.17), DeepFilterNet3 2.58 (typing 1.83, about the raw mic's 1.80).
fn reference(model: NsModel) -> (f32, &'static str) {
    match model {
        NsModel::DpdfNet2 => (
            3.94,
            "Best quality, keeps speech intact under keyboard noise",
        ),
        NsModel::DeepFilterNet3 => (0.652, "Light: for slower computers"),
        NsModel::RnNoise => (0.027, "Lightest neural model, removes less noise"),
        NsModel::WebRtc => (0.008, "Classic statistical suppressor"),
        NsModel::Off => (0.0, "No noise suppression"),
        NsModel::DpdfNet8 => (12.717, "Offline evaluation only"),
        NsModel::FastEnhancer => (0.632, "Offline evaluation only"),
    }
}

/// The name settings show.
pub fn display_name(model: NsModel) -> &'static str {
    match model {
        NsModel::DpdfNet2 => "DPDFNet-2",
        NsModel::DpdfNet8 => "DPDFNet-8",
        NsModel::DeepFilterNet3 => "DeepFilterNet3",
        NsModel::RnNoise => "RNNoise",
        NsModel::WebRtc => "WebRTC",
        NsModel::FastEnhancer => "FastEnhancer",
        NsModel::Off => "Off",
    }
}

pub fn catalog(opts: &NsOptions) -> Vec<ModelEntry> {
    let default = flux_audio::engine::default_model();
    let light = flux_audio::engine::fallback_model();
    OFFERED
        .iter()
        .map(|&m| {
            let info = m.info();
            let available = m.is_available(opts);
            let note = if !m.compiled_in() {
                Some("not included in this build".to_string())
            } else if !available {
                match info.weights {
                    Weights::File { file, bytes, .. } => Some(format!(
                        "needs its weights file ({:.1} MB) at models/{file}",
                        bytes as f64 / 1e6
                    )),
                    _ => None,
                }
            } else {
                None
            };
            let (cpu_ms, description) = reference(m);
            ModelEntry {
                id: info.id,
                name: display_name(m),
                latency_ms: info.latency_samples as f32 / 48.0,
                cpu_ms,
                description,
                available,
                is_default: m == default,
                is_light: m == light,
                note,
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn offers_dpdfnet2_first_and_hides_fastenhancer() {
        let list = catalog(&NsOptions::default());
        let ids: Vec<&str> = list.iter().map(|m| m.id).collect();
        assert_eq!(
            ids,
            ["dpdfnet2", "deepfilternet3", "rnnoise", "webrtc", "off"]
        );
        assert!(list[0].is_default);
        assert!(list[1].is_light);
        assert_eq!(list[0].name, "DPDFNet-2");
        assert_eq!(list[0].latency_ms, 50.0);
        let dfn = list.iter().find(|m| m.id == "deepfilternet3").unwrap();
        assert_eq!(dfn.latency_ms, 30.0);
        assert!(dfn.available);
    }

    /// Debug builds (`npm run tauri dev`, these tests) must load the neural
    /// models too: unoptimized tract rejects their graphs in debug-only
    /// checks, which the workspace's dev-profile overrides keep out.
    #[test]
    fn neural_models_load_in_this_build() {
        let opts = NsOptions::default();
        for m in [NsModel::DeepFilterNet3, NsModel::RnNoise, NsModel::WebRtc] {
            if let Err(e) = m.build(&opts) {
                panic!("{m} does not load: {e}");
            }
        }
        if NsModel::DpdfNet2.is_available(&opts) {
            if let Err(e) = NsModel::DpdfNet2.build(&opts) {
                panic!("dpdfnet2 does not load: {e}");
            }
        }
    }
}
