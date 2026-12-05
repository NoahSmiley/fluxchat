//! Speech detection for speaking indicators and voice gating.
//!
//! The detector judges the fully processed capture signal, after echo
//! cancellation, the noise model, AGC2 and the limiter: what would be sent.
//! Noise the model removed cannot open the gate, and neither can the far
//! end's voice that AEC3 removed. The probability comes from Silero VAD v5
//! (see [`crate::silero`]), or from an RNNoise instance's VAD head if Silero
//! fails to load.
//!
//! The decision has hysteresis: a frame at or above `threshold` makes the
//! speaker active, and activity holds while the probability stays above
//! `threshold - 0.15` and for `hold_ms` after it drops below (the hangover,
//! which keeps the gate open across the gaps between words).

use crate::frame::{Frame, FRAME_MS};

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
}

impl Default for VadConfig {
    fn default() -> Self {
        Self {
            threshold: 0.6,
            attack_frames: 2,
            hold_ms: 250,
        }
    }
}

enum Backend {
    Silero(Box<crate::silero::Silero>),
    RnNoise {
        state: Box<nnnoiseless::DenoiseState<'static>>,
        scaled: Box<Frame>,
        scratch: Box<Frame>,
    },
}

impl Backend {
    fn new() -> Self {
        match crate::silero::Silero::new() {
            Ok(s) => Backend::Silero(Box::new(s)),
            Err(e) => {
                log::warn!("flux-audio: {e}; using a simpler speech detector");
                Backend::RnNoise {
                    state: nnnoiseless::DenoiseState::new(),
                    scaled: Box::new([0.0; crate::frame::FRAME_SIZE]),
                    scratch: Box::new([0.0; crate::frame::FRAME_SIZE]),
                }
            }
        }
    }

    fn name(&self) -> &'static str {
        match self {
            Backend::Silero(_) => "silero",
            Backend::RnNoise { .. } => "rnnoise",
        }
    }

    fn probability(&mut self, frame: &Frame) -> f32 {
        match self {
            Backend::Silero(s) => s.process(frame),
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

    /// Which model scores speech: "silero" or "rnnoise".
    pub fn backend(&self) -> &'static str {
        self.backend.name()
    }

    pub fn set_config(&mut self, config: VadConfig) {
        self.config = config;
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
            Backend::Silero(_) => 1,
            Backend::RnNoise { .. } => self.config.attack_frames.max(1),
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

    pub fn is_active(&self) -> bool {
        self.active
    }
}
