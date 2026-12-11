//! User-facing voice settings, as the web client stores and sends them.

use flux_audio::{NsModel, VadConfig};
use serde::{Deserialize, Serialize};

/// How the microphone opens. Voice activity sends it whenever the user is
/// unmuted (through the speech gate when voice gating is on); push to talk
/// only while the push-to-talk key is held, whatever else says
/// ([`crate::VoiceClient::set_hold`]).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum InputMode {
    #[default]
    VoiceActivity,
    PushToTalk,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct VoiceSettings {
    /// Device id from [`crate::DeviceInfo::id`]; `None` follows the system default.
    pub input_device: Option<String>,
    pub output_device: Option<String>,
    /// Noise suppression (DPDFNet-2) on or off.
    pub noise_suppression: bool,
    pub echo_cancellation: bool,
    pub auto_gain_control: bool,
    /// Transmit only while speaking (the engine's speech gate).
    pub voice_gating: bool,
    /// Gate sensitivity, 0 (most sensitive) to 1.
    pub sensitivity: f32,
    /// Linear gains, 0-2.
    pub mic_volume: f32,
    pub speaker_volume: f32,
    /// Voice activity or push to talk.
    pub input_mode: InputMode,
    /// The push-to-talk sounds (crate::cue): "on" as a hold key opens the microphone (push to
    /// talk pressed, push to mute let go), "off" as one closes it.
    pub push_to_talk_on_sound: bool,
    pub push_to_talk_off_sound: bool,
}

impl Default for VoiceSettings {
    fn default() -> Self {
        Self {
            input_device: None,
            output_device: None,
            noise_suppression: true,
            echo_cancellation: true,
            auto_gain_control: true,
            voice_gating: false,
            sensitivity: 0.5,
            mic_volume: 1.0,
            speaker_volume: 1.0,
            input_mode: InputMode::VoiceActivity,
            push_to_talk_on_sound: true,
            push_to_talk_off_sound: true,
        }
    }
}

/// A partial update; absent fields stay as they are, and fields this
/// version does not know (an older client's `noiseModel`) are ignored. An
/// empty device id selects the system default.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsPatch {
    pub input_device: Option<String>,
    pub output_device: Option<String>,
    pub noise_suppression: Option<bool>,
    pub echo_cancellation: Option<bool>,
    pub auto_gain_control: Option<bool>,
    pub voice_gating: Option<bool>,
    pub sensitivity: Option<f32>,
    pub mic_volume: Option<f32>,
    pub speaker_volume: Option<f32>,
    pub input_mode: Option<InputMode>,
    pub push_to_talk_on_sound: Option<bool>,
    pub push_to_talk_off_sound: Option<bool>,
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
        if let Some(v) = p.noise_suppression {
            self.noise_suppression = v;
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
        if let Some(v) = p.input_mode {
            self.input_mode = v;
        }
        if let Some(v) = p.push_to_talk_on_sound {
            self.push_to_talk_on_sound = v;
        }
        if let Some(v) = p.push_to_talk_off_sound {
            self.push_to_talk_off_sound = v;
        }
    }

    /// Whether the speech gate runs: voice gating, in voice activity only.
    /// Under push to talk the key decides, so the gate stands down (and with
    /// it the DTX that gating turns on).
    pub fn gating(&self) -> bool {
        self.voice_gating && self.input_mode == InputMode::VoiceActivity
    }

    /// What the settings ask the engine to run: DPDFNet-2, or nothing.
    pub fn model(&self) -> NsModel {
        if self.noise_suppression {
            NsModel::DpdfNet2
        } else {
            NsModel::Off
        }
    }

    /// The speech detector (Silero VAD, as in the browser path).
    /// Sensitivity maps onto its threshold the way the browser maps it:
    /// 0.35 (whispers) to 0.85. The gate that uses it runs on the capture
    /// thread, with pre-roll ([`crate::audio::AudioConfig::voice_gating`]).
    pub fn vad(&self) -> VadConfig {
        VadConfig {
            threshold: 0.35 + 0.5 * self.sensitivity.clamp(0.0, 1.0),
            ..VadConfig::default()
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
                r#"{"inputDevice":"coreaudio:mic","micVolume":5,"noiseSuppression":false}"#,
            )
            .unwrap(),
        );
        assert_eq!(s.input_device.as_deref(), Some("coreaudio:mic"));
        assert_eq!(s.mic_volume, 2.0);
        assert_eq!(s.model(), NsModel::Off);
        s.apply(serde_json::from_str(r#"{"inputDevice":"","noiseSuppression":true}"#).unwrap());
        assert_eq!(s.input_device, None);
        assert_eq!(s.model(), NsModel::DpdfNet2);
    }

    #[test]
    fn push_to_talk_stands_the_speech_gate_down() {
        let mut s = VoiceSettings {
            voice_gating: true,
            ..VoiceSettings::default()
        };
        assert!(s.gating());
        s.apply(serde_json::from_str(r#"{"inputMode":"pushToTalk"}"#).unwrap());
        assert_eq!(s.input_mode, InputMode::PushToTalk);
        assert!(!s.gating());
        assert!(s.voice_gating, "the setting itself is kept for voice activity");
        s.apply(serde_json::from_str(r#"{"inputMode":"voiceActivity"}"#).unwrap());
        assert!(s.gating());
        // An unknown mode is refused rather than guessed at.
        assert!(serde_json::from_str::<SettingsPatch>(r#"{"inputMode":"always"}"#).is_err());
    }

    /// The push-to-talk sounds are on until turned off, each on its own.
    #[test]
    fn push_to_talk_sounds_are_on_until_turned_off() {
        let mut s = VoiceSettings::default();
        assert!(s.push_to_talk_on_sound && s.push_to_talk_off_sound);
        s.apply(serde_json::from_str(r#"{"pushToTalkOffSound":false}"#).unwrap());
        assert!(s.push_to_talk_on_sound);
        assert!(!s.push_to_talk_off_sound);
        s.apply(serde_json::from_str(r#"{"pushToTalkOnSound":false,"pushToTalkOffSound":true}"#).unwrap());
        assert!(!s.push_to_talk_on_sound);
        assert!(s.push_to_talk_off_sound);
    }

    /// Settings saved when there was a choice of models still apply: a
    /// model that is gone (or any model) means the default, noise
    /// suppression on, without an error.
    #[test]
    fn a_removed_model_lands_on_the_default() {
        assert!(VoiceSettings::default().noise_suppression);
        for old in [
            r#"{"noiseModel":"deepfilternet3","noiseModelManual":true,"micVolume":0.5}"#,
            r#"{"noiseModel":"rnnoise","noiseModelManual":true}"#,
            r#"{"noiseModel":"webrtc"}"#,
        ] {
            let mut s = VoiceSettings::default();
            let patch: SettingsPatch = serde_json::from_str(old).unwrap();
            s.apply(patch);
            assert_eq!(s.model(), NsModel::DpdfNet2, "{old}");
        }
    }
}
