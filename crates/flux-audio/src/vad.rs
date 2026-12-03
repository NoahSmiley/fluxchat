//! Speech detection for speaking indicators and voice gating.
//!
//! The detector judges the fully processed capture signal, after echo
//! cancellation, the noise model, AGC2 and the limiter: what would be sent.
//! Noise the model removed cannot open the gate, and neither can the far
//! end's voice that AEC3 removed. The probability comes from Silero VAD v5
//! (see [`crate::silero`]); builds without the `silero` feature use an
//! RNNoise instance's VAD head, or an energy detector without `rnnoise`.
//!
//! The decision has hysteresis: a frame at or above `threshold` makes the
//! speaker active, and activity holds while the probability stays above
//! `threshold - 0.15` and for `hold_ms` after it drops below (the hangover,
//! which keeps the gate open across the gaps between words).

use crate::frame::{Frame, FRAME_MS, SAMPLE_RATE};

/// How far below the opening threshold the probability may fall before the
/// hangover starts (Silero's reference wrapper uses the same 0.15).
const HYSTERESIS: f32 = 0.15;

#[derive(Clone, Copy, Debug)]
pub struct VadConfig {
    /// Speech probability at or above which a frame counts as speech.
    pub threshold: f32,
    /// Consecutive speech frames needed to become active (rejects clicks
    /// with the per-frame detectors; Silero scores 32 ms at a time and
    /// needs no more than one).
    pub attack_frames: u32,
    /// How long activity is held after the probability drops, in ms.
    pub hold_ms: u32,
    /// Attenuate the output while not speaking (voice-activity transmit).
    /// The desktop client gates on its own (with pre-roll) and leaves this
    /// off; it serves other users of the engine.
    pub gate: bool,
    /// Gain applied by a closed gate, in dB.
    pub gate_attenuation_db: f32,
    /// Gate open/close ramp, in ms.
    pub gate_ramp_ms: f32,
}

impl Default for VadConfig {
    fn default() -> Self {
        Self {
            threshold: 0.6,
            attack_frames: 2,
            hold_ms: 250,
            gate: false,
            gate_attenuation_db: -80.0,
            gate_ramp_ms: 10.0,
        }
    }
}

enum Backend {
    #[cfg(feature = "silero")]
    Silero(Box<crate::silero::Silero>),
    #[cfg(feature = "rnnoise")]
    RnNoise {
        state: Box<nnnoiseless::DenoiseState<'static>>,
        scaled: Box<Frame>,
        scratch: Box<Frame>,
    },
    #[cfg_attr(feature = "rnnoise", allow(dead_code))]
    Energy { floor_db: f32 },
}

impl Backend {
    fn new() -> Self {
        #[cfg(feature = "silero")]
        match crate::silero::Silero::new() {
            Ok(s) => return Backend::Silero(Box::new(s)),
            Err(e) => log::warn!("flux-audio: {e}; using a simpler speech detector"),
        }
        Self::fallback()
    }

    fn fallback() -> Self {
        #[cfg(feature = "rnnoise")]
        {
            Backend::RnNoise {
                state: nnnoiseless::DenoiseState::new(),
                scaled: Box::new([0.0; crate::frame::FRAME_SIZE]),
                scratch: Box::new([0.0; crate::frame::FRAME_SIZE]),
            }
        }
        #[cfg(not(feature = "rnnoise"))]
        {
            Backend::Energy { floor_db: -60.0 }
        }
    }

    fn name(&self) -> &'static str {
        match self {
            #[cfg(feature = "silero")]
            Backend::Silero(_) => "silero",
            #[cfg(feature = "rnnoise")]
            Backend::RnNoise { .. } => "rnnoise",
            Backend::Energy { .. } => "energy",
        }
    }

    fn probability(&mut self, frame: &Frame) -> f32 {
        match self {
            #[cfg(feature = "silero")]
            Backend::Silero(s) => s.process(frame),
            #[cfg(feature = "rnnoise")]
            Backend::RnNoise {
                state,
                scaled,
                scratch,
            } => {
                for (d, &s) in scaled.iter_mut().zip(frame.iter()) {
                    *d = s * 32768.0;
                }
                state.process_frame(&mut scratch[..], &scaled[..])
            }
            Backend::Energy { floor_db } => {
                let e = crate::analysis::power_db(frame);
                // Fast-down, slow-up noise floor tracker (~3 dB/s rise).
                if e < *floor_db {
                    *floor_db = 0.7 * *floor_db + 0.3 * e;
                } else {
                    *floor_db += 0.03;
                }
                let snr = e - *floor_db;
                1.0 / (1.0 + (-(snr - 10.0) / 2.5).exp())
            }
        }
    }
}

/// Per-frame speech probability plus a held "voice active" decision.
pub struct SpeechDetector {
    backend: Backend,
    config: VadConfig,
    probability: f32,
    active: bool,
    run: u32,
    since_speech: u32,
}

impl SpeechDetector {
    /// Builds the detector (loads Silero: tens of ms; not for the audio
    /// thread).
    pub fn new(config: VadConfig) -> Self {
        Self {
            backend: Backend::new(),
            config,
            probability: 0.0,
            active: false,
            run: 0,
            since_speech: u32::MAX,
        }
    }

    /// Which model scores speech: "silero", "rnnoise" or "energy".
    pub fn backend(&self) -> &'static str {
        self.backend.name()
    }

    pub fn set_config(&mut self, config: VadConfig) {
        self.config = config;
    }

    pub fn config(&self) -> VadConfig {
        self.config
    }

    /// Analyzes one frame; returns the speech probability.
    pub fn process(&mut self, frame: &Frame) -> f32 {
        let p = self.backend.probability(frame);
        self.probability = if p.is_finite() {
            p.clamp(0.0, 1.0)
        } else {
            0.0
        };
        let attack = match self.backend {
            #[cfg(feature = "silero")]
            Backend::Silero(_) => 1,
            _ => self.config.attack_frames.max(1),
        };
        let threshold = self.config.threshold;
        let speech = if self.active {
            self.probability >= threshold - HYSTERESIS
        } else {
            self.probability >= threshold
        };
        if speech {
            self.run = self.run.saturating_add(1);
            if self.active || self.run >= attack {
                self.active = true;
                self.since_speech = 0;
            }
        } else {
            self.run = 0;
            self.since_speech = self.since_speech.saturating_add(1);
            let hold_frames = (self.config.hold_ms as f32 / FRAME_MS).ceil() as u32;
            if self.since_speech > hold_frames {
                self.active = false;
            }
        }
        self.probability
    }

    pub fn probability(&self) -> f32 {
        self.probability
    }

    pub fn is_active(&self) -> bool {
        self.active
    }
}

/// Smooth output gate driven by the detector.
pub struct Gate {
    gain: f32,
}

impl Default for Gate {
    fn default() -> Self {
        Self { gain: 1.0 }
    }
}

impl Gate {
    pub fn apply(&mut self, frame: &mut Frame, open: bool, config: &VadConfig) {
        let floor = 10f32.powf(config.gate_attenuation_db.min(0.0) / 20.0);
        let target = if open { 1.0 } else { floor };
        if self.gain == target {
            if target != 1.0 {
                frame.iter_mut().for_each(|s| *s *= target);
            }
            return;
        }
        let ramp = (config.gate_ramp_ms.max(0.5) * 1e-3 * SAMPLE_RATE as f32).max(1.0);
        let step = (1.0 - floor) / ramp;
        for s in frame.iter_mut() {
            if self.gain < target {
                self.gain = (self.gain + step).min(target);
            } else if self.gain > target {
                self.gain = (self.gain - step).max(target);
            }
            *s *= self.gain;
        }
    }

    pub fn gain(&self) -> f32 {
        self.gain
    }
}
