//! The noise models the app offers, with what each costs.

use flux_audio::ns::{NsOptions, DPDFNET2_WEIGHTS};
use flux_audio::NsModel;
use serde::Serialize;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelEntry {
    pub id: &'static str,
    pub name: &'static str,
    /// Algorithmic delay the model adds, ms.
    pub latency_ms: f32,
    /// Mean processing time per 10 ms frame, measured on an Apple M4 Pro
    /// (one thread). The live figure for this machine is in the stats
    /// (`processMs`).
    pub cpu_ms: f32,
    /// One line for the settings menu.
    pub description: &'static str,
    /// For file-based weights, the file is present.
    pub available: bool,
    pub is_default: bool,
    /// The light model the default falls back to on slow computers.
    pub is_light: bool,
    /// Why it is unavailable, or a short note.
    pub note: Option<String>,
}

/// The name settings show, the reference cost (mean ms per 10 ms frame) and a
/// description. DNSMOS OVRL of the full capture chain on the 38 DNS5 headset
/// clips: DPDFNet-2 2.63 (typing 2.17), DeepFilterNet3 2.58 (typing 1.83,
/// about the raw mic's 1.80).
fn about(model: NsModel) -> (&'static str, f32, &'static str) {
    match model {
        NsModel::DpdfNet2 => (
            "DPDFNet-2",
            2.37,
            "Best quality, keeps speech intact under keyboard noise",
        ),
        NsModel::DeepFilterNet3 => ("DeepFilterNet3", 0.30, "Light: for slower computers"),
        NsModel::RnNoise => (
            "RNNoise",
            0.027,
            "Lightest neural model, removes less noise",
        ),
        NsModel::WebRtc => ("WebRTC", 0.008, "Classic statistical suppressor"),
        NsModel::Off => ("Off", 0.0, "No noise suppression"),
    }
}

/// The name settings show.
pub fn display_name(model: NsModel) -> &'static str {
    about(model).0
}

/// The models offered in settings, in menu order: best first.
pub fn catalog(opts: &NsOptions) -> Vec<ModelEntry> {
    let default = flux_audio::engine::default_model();
    let light = flux_audio::engine::fallback_model();
    NsModel::ALL
        .into_iter()
        .rev()
        .map(|m| {
            let available = m.is_available(opts);
            let (name, cpu_ms, description) = about(m);
            ModelEntry {
                id: m.id(),
                name,
                latency_ms: m.latency_samples() as f32 / 48.0,
                cpu_ms,
                description,
                available,
                is_default: m == default,
                is_light: m == light,
                note: (!available).then(|| {
                    format!("needs its weights file (10.5 MB) at models/{DPDFNET2_WEIGHTS}")
                }),
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn offers_dpdfnet2_first() {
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
}
