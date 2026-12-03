//! User-facing voice settings, as the web client stores and sends them.

use flux_audio::{NsModel, VadConfig};
use serde::{Deserialize, Serialize};

use crate::audio::AudioConfig;
use crate::playout::PlayoutConfig;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct VoiceSettings {
    /// Device id from [`crate::DeviceInfo::id`]; `None` follows the system default.
    pub input_device: Option<String>,
    pub output_device: Option<String>,
    /// Noise model id (see [`crate::models`]).
    pub noise_model: String,
    /// The user picked the model. An automatic choice (the default) may be
    /// replaced by the light model on a machine too slow for it; a manual
    /// one never is.
    pub noise_model_manual: bool,
    pub echo_cancellation: bool,
    pub auto_gain_control: bool,
    /// Transmit only while speaking (the engine's speech gate).
    pub voice_gating: bool,
    /// Gate sensitivity, 0 (most sensitive) to 1.
    pub sensitivity: f32,
    /// Linear gains, 0-2.
    pub mic_volume: f32,
    pub speaker_volume: f32,
}

impl Default for VoiceSettings {
    fn default() -> Self {
        Self {
            input_device: None,
            output_device: None,
            noise_model: flux_audio::engine::default_model().id().to_string(),
            noise_model_manual: false,
            echo_cancellation: true,
            auto_gain_control: true,
            voice_gating: false,
            sensitivity: 0.5,
            mic_volume: 1.0,
            speaker_volume: 1.0,
        }
    }
}

/// A partial update; absent fields stay as they are. An empty device id
/// selects the system default.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsPatch {
    pub input_device: Option<String>,
    pub output_device: Option<String>,
    pub noise_model: Option<String>,
    pub noise_model_manual: Option<bool>,
    pub echo_cancellation: Option<bool>,
    pub auto_gain_control: Option<bool>,
    pub voice_gating: Option<bool>,
    pub sensitivity: Option<f32>,
    pub mic_volume: Option<f32>,
    pub speaker_volume: Option<f32>,
}

fn device(id: String) -> Option<String> {
    let id = id.trim().to_string();
    (!id.is_empty()).then_some(id)
}

impl VoiceSettings {
    pub fn apply(&mut self, p: SettingsPatch) {
        if let Some(v) = p.input_device {
            self.input_device = device(v);
        }
        if let Some(v) = p.output_device {
            self.output_device = device(v);
        }
        if let Some(v) = p.noise_model {
            self.noise_model = v;
        }
        if let Some(v) = p.noise_model_manual {
            self.noise_model_manual = v;
        }
        if !self.noise_model_manual {
            self.noise_model = flux_audio::engine::default_model().id().to_string();
        }
        if let Some(v) = p.echo_cancellation {
            self.echo_cancellation = v;
        }
        if let Some(v) = p.auto_gain_control {
            self.auto_gain_control = v;
        }
        if let Some(v) = p.voice_gating {
            self.voice_gating = v;
        }
        if let Some(v) = p.sensitivity {
            self.sensitivity = v.clamp(0.0, 1.0);
        }
        if let Some(v) = p.mic_volume {
            self.mic_volume = v.clamp(0.0, 2.0);
        }
        if let Some(v) = p.speaker_volume {
            self.speaker_volume = v.clamp(0.0, 2.0);
        }
    }

    /// The model to run: the chosen one if it is known, real-time and
    /// compiled in, otherwise the default.
    pub fn model(&self) -> NsModel {
        self.noise_model
            .parse::<NsModel>()
            .ok()
            .filter(|m| m.compiled_in() && m.is_realtime())
            .unwrap_or_else(flux_audio::engine::default_model)
    }

    /// The speech detector (Silero VAD, as in the browser path).
    /// Sensitivity maps onto its threshold the way the browser maps it:
    /// 0.35 (whispers) to 0.85. The gate that uses it runs on the capture
    /// thread, with pre-roll ([`AudioConfig::voice_gating`]).
    pub fn vad(&self) -> VadConfig {
        VadConfig {
            gate: false,
            threshold: 0.35 + 0.5 * self.sensitivity.clamp(0.0, 1.0),
            ..VadConfig::default()
        }
    }

    pub fn audio_config(&self, playout: PlayoutConfig) -> AudioConfig {
        AudioConfig {
            input_device: self.input_device.clone(),
            output_device: self.output_device.clone(),
            noise_model: self.model(),
            echo_cancellation: self.echo_cancellation,
            auto_gain: self.auto_gain_control,
            vad: self.vad(),
            voice_gating: self.voice_gating,
            mic_gain: self.mic_volume,
            master_volume: self.speaker_volume,
            playout,
            ..AudioConfig::default()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn patch_applies_and_clamps() {
        let mut s = VoiceSettings::default();
        s.apply(
            serde_json::from_str(
                r#"{"inputDevice":"coreaudio:mic","micVolume":5,"noiseModel":"rnnoise","noiseModelManual":true}"#,
            )
            .unwrap(),
        );
        assert_eq!(s.input_device.as_deref(), Some("coreaudio:mic"));
        assert_eq!(s.mic_volume, 2.0);
        assert_eq!(s.model(), NsModel::RnNoise);
        s.apply(serde_json::from_str(r#"{"inputDevice":""}"#).unwrap());
        assert_eq!(s.input_device, None);
    }

    #[test]
    fn unknown_or_offline_models_fall_back_to_the_default() {
        let mut s = VoiceSettings {
            noise_model: "nonsense".into(),
            ..Default::default()
        };
        assert_eq!(s.model(), flux_audio::engine::default_model());
        s.noise_model = "dpdfnet8".into(); // not real-time
        assert_eq!(s.model(), flux_audio::engine::default_model());
    }

    #[test]
    fn default_model_is_dpdfnet2() {
        assert_eq!(VoiceSettings::default().noise_model, "dpdfnet2");
        assert_eq!(VoiceSettings::default().model(), NsModel::DpdfNet2);
    }

    #[test]
    fn an_automatic_choice_always_means_the_default() {
        let mut s = VoiceSettings::default();
        s.apply(serde_json::from_str(r#"{"noiseModel":"rnnoise"}"#).unwrap());
        assert_eq!(s.noise_model, "dpdfnet2");
    }
}
