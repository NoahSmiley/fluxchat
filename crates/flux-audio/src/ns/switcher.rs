//! Mid-stream model switching without clicks.
//!
//! A newly installed suppressor first runs in the background on the same
//! input for a warm-up period (recurrent state, running normalizations and
//! noise estimates settle) while the current model keeps producing the
//! output. Then the output crossfades from old to new with a raised-cosine
//! ramp. Both streams are continuous, so the mix is continuous: no step, no
//! click. Models with different latencies cannot be sample-aligned without
//! time-stretching, so for the few milliseconds of the fade the listener
//! hears both delays mixed, which is far less audible than a discontinuity.

use std::f32::consts::PI;

use super::{NoiseSuppressor, NsModel};
use crate::frame::{Frame, FRAME_SIZE};

#[derive(Clone, Copy, Debug)]
pub struct CrossfadeConfig {
    /// Frames the incoming model runs before it is heard.
    pub warmup_frames: usize,
    /// Frames over which the output crossfades (0 = hard cut).
    pub fade_frames: usize,
}

impl Default for CrossfadeConfig {
    fn default() -> Self {
        // 200 ms warm-up, 30 ms fade.
        Self {
            warmup_frames: 20,
            fade_frames: 3,
        }
    }
}

struct Pending {
    ns: Box<dyn NoiseSuppressor>,
    frames_done: usize,
}

/// Holds the active suppressor and performs warm-up + crossfade switches.
pub struct SuppressorSlot {
    active: Box<dyn NoiseSuppressor>,
    pending: Option<Pending>,
    retired: Vec<Box<dyn NoiseSuppressor>>,
    config: CrossfadeConfig,
    dry: Frame,
    wet: Frame,
}

impl SuppressorSlot {
    pub fn new(active: Box<dyn NoiseSuppressor>, config: CrossfadeConfig) -> Self {
        Self {
            active,
            pending: None,
            retired: Vec::with_capacity(4),
            config,
            dry: [0.0; FRAME_SIZE],
            wet: [0.0; FRAME_SIZE],
        }
    }

    /// The model currently heard (the old one until a switch completes).
    pub fn active_model(&self) -> NsModel {
        self.active.model()
    }

    /// The model being switched to, if a switch is in progress.
    pub fn pending_model(&self) -> Option<NsModel> {
        self.pending.as_ref().map(|p| p.ns.model())
    }

    pub fn is_switching(&self) -> bool {
        self.pending.is_some()
    }

    /// Latency of the model currently heard.
    pub fn latency_samples(&self) -> usize {
        self.active.latency_samples()
    }

    pub fn speech_probability(&self) -> Option<f32> {
        self.active.speech_probability()
    }

    pub fn set_crossfade(&mut self, config: CrossfadeConfig) {
        self.config = config;
    }

    /// Starts switching to `ns`. A switch already in progress is abandoned
    /// (its incoming model is retired) and the new one starts from scratch,
    /// so rapid toggling never stacks fades.
    pub fn install(&mut self, ns: Box<dyn NoiseSuppressor>) {
        if let Some(old) = self.pending.take() {
            self.retire(old.ns);
        }
        self.pending = Some(Pending { ns, frames_done: 0 });
    }

    /// Suppressors that are no longer used. The engine hands them back to
    /// the control thread so they are not deallocated on the audio thread.
    pub fn take_retired(&mut self) -> Option<Box<dyn NoiseSuppressor>> {
        self.retired.pop()
    }

    fn retire(&mut self, ns: Box<dyn NoiseSuppressor>) {
        if self.retired.len() < self.retired.capacity() {
            self.retired.push(ns);
        } else {
            drop(ns);
        }
    }

    pub fn process(&mut self, frame: &mut Frame) {
        let Some(pending) = self.pending.as_mut() else {
            self.active.process_frame(frame);
            return;
        };
        self.dry = *frame;
        self.active.process_frame(frame);
        self.wet = self.dry;
        pending.ns.process_frame(&mut self.wet);

        let k = pending.frames_done;
        let warmup = self.config.warmup_frames;
        let fade = self.config.fade_frames;
        if k >= warmup && fade > 0 {
            let fade_len = (fade * FRAME_SIZE) as f32;
            let base = (k - warmup) * FRAME_SIZE;
            for (i, (out, &wet)) in frame.iter_mut().zip(self.wet.iter()).enumerate() {
                let t = (base + i + 1) as f32 / fade_len;
                let g = 0.5 - 0.5 * (PI * t.min(1.0)).cos();
                *out = *out * (1.0 - g) + wet * g;
            }
        }
        pending.frames_done += 1;
        if pending.frames_done >= warmup + fade {
            if fade == 0 {
                *frame = self.wet;
            }
            let pending = self.pending.take().expect("pending");
            let old = std::mem::replace(&mut self.active, pending.ns);
            self.retire(old);
        }
    }

    /// Resets the active model (and drops any pending switch).
    pub fn reset(&mut self) {
        if let Some(p) = self.pending.take() {
            self.retire(p.ns);
        }
        self.active.reset();
    }
}
