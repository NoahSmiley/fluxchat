//! Mid-stream model switching without clicks, and models that start
//! settled.
//!
//! A newly installed suppressor first runs in the background on the same
//! input for a warm-up period while the current model keeps producing the
//! output. The warm-up lasts as long as the incoming model needs to settle
//! ([`NoiseSuppressor::settle_frames`]: seconds for the neural models, whose
//! running feature normalization and recurrent state adapt to the stream),
//! and at least [`CrossfadeConfig::warmup_frames`]. Then the output
//! crossfades from old to new with a raised-cosine ramp. Both streams are
//! continuous, so the mix is continuous: no step, no click. Models with
//! different latencies cannot be sample-aligned without time-stretching, so
//! for the few milliseconds of the fade the listener hears both delays mixed,
//! which is far less audible than a discontinuity.
//!
//! A model that starts with the stream (a call, the mic test) has nothing
//! playing before it, so [`SuppressorSlot::warming`] puts a stand-in in
//! front of it the same way (`standin.rs`), and [`SuppressorSlot::replace`]
//! does so mid-stream for a model that cannot keep up and must go at once.
//! The model warming behind a stand-in processes every frame from the start,
//! so once it is heard its output is exactly what it would have been had it
//! been heard all along.

use std::f32::consts::PI;

use super::{NoiseSuppressor, NsModel};
use crate::frame::{Frame, FRAME_SIZE};

#[derive(Clone, Copy, Debug)]
pub struct CrossfadeConfig {
    /// Fewest frames an incoming model runs before it is heard.
    pub warmup_frames: usize,
    /// Frames over which the output crossfades (0 = hard cut).
    pub fade_frames: usize,
}

impl Default for CrossfadeConfig {
    fn default() -> Self {
        // At least 200 ms of warm-up, 30 ms fade.
        Self {
            warmup_frames: 20,
            fade_frames: 3,
        }
    }
}

struct Pending {
    ns: Box<dyn NoiseSuppressor>,
    frames_done: usize,
    /// Frames before the crossfade starts.
    warmup: usize,
    /// Warming up behind a stand-in, which reports this model: not a switch
    /// anyone asked for.
    cold: bool,
}

/// Holds the active suppressor and performs warm-up + crossfade switches.
pub struct SuppressorSlot {
    active: Box<dyn NoiseSuppressor>,
    pending: Option<Pending>,
    /// A model fading out under the stand-in that replaced it, and the
    /// frames of its fade so far.
    leaving: Option<(Box<dyn NoiseSuppressor>, usize)>,
    retired: Vec<Box<dyn NoiseSuppressor>>,
    config: CrossfadeConfig,
    dry: Frame,
    wet: Frame,
}

/// Raised-cosine crossfade of `to` into `out` for fade frame `k` of `fade`.
fn crossfade(out: &mut Frame, to: &Frame, k: usize, fade: usize) {
    let fade_len = (fade * FRAME_SIZE) as f32;
    let base = k * FRAME_SIZE;
    for (i, (o, &t)) in out.iter_mut().zip(to.iter()).enumerate() {
        let x = (base + i + 1) as f32 / fade_len;
        let g = 0.5 - 0.5 * (PI * x.min(1.0)).cos();
        *o = *o * (1.0 - g) + t * g;
    }
}

impl SuppressorSlot {
    pub fn new(active: Box<dyn NoiseSuppressor>, config: CrossfadeConfig) -> Self {
        Self {
            active,
            pending: None,
            leaving: None,
            retired: Vec::with_capacity(4),
            config,
            dry: [0.0; FRAME_SIZE],
            wet: [0.0; FRAME_SIZE],
        }
    }

    /// Starts `model` with a stream it has not heard yet: `stand_in` (which
    /// reports `model` and has its latency) is heard while the model warms up
    /// on the same input, then the output crossfades to the model.
    pub fn warming(
        model: Box<dyn NoiseSuppressor>,
        stand_in: Box<dyn NoiseSuppressor>,
        config: CrossfadeConfig,
    ) -> Self {
        let mut slot = Self::new(stand_in, config);
        slot.pending = Some(Pending {
            warmup: slot.warmup_for(model.as_ref()),
            ns: model,
            frames_done: 0,
            cold: true,
        });
        slot
    }

    fn warmup_for(&self, ns: &dyn NoiseSuppressor) -> usize {
        self.config.warmup_frames.max(ns.settle_frames())
    }

    /// The model currently heard (the old one until a switch completes; the
    /// model itself while its stand-in plays).
    pub fn active_model(&self) -> NsModel {
        self.active.model()
    }

    /// A switch someone asked for is under way: two models run.
    pub fn is_switching(&self) -> bool {
        self.leaving.is_some() || self.pending.as_ref().is_some_and(|p| !p.cold)
    }

    /// Latency of the model currently heard.
    pub fn latency_samples(&self) -> usize {
        self.active.latency_samples()
    }

    /// Starts switching to `ns`: the current model stays heard until `ns`
    /// has settled. A switch already in progress is abandoned (its incoming
    /// model is retired) and the new one starts from scratch, so rapid
    /// toggling never stacks fades.
    pub fn install(&mut self, ns: Box<dyn NoiseSuppressor>) {
        if let Some(old) = self.pending.take() {
            self.retire(old.ns);
        }
        self.pending = Some(Pending {
            warmup: self.warmup_for(ns.as_ref()),
            ns,
            frames_done: 0,
            cold: false,
        });
    }

    /// Switches to `ns` without keeping the current model running while it
    /// warms up (it cannot keep up): the current model fades out under
    /// `stand_in` at once, and `ns` takes over from the stand-in once it has
    /// settled.
    pub fn replace(&mut self, ns: Box<dyn NoiseSuppressor>, stand_in: Box<dyn NoiseSuppressor>) {
        if let Some(old) = self.pending.take() {
            self.retire(old.ns);
        }
        if let Some((old, _)) = self.leaving.take() {
            self.retire(old);
        }
        let old = std::mem::replace(&mut self.active, stand_in);
        self.leaving = Some((old, 0));
        self.pending = Some(Pending {
            warmup: self.warmup_for(ns.as_ref()),
            ns,
            frames_done: 0,
            cold: true,
        });
    }

    /// The model for another stream (the next call): the one being switched
    /// or warmed up to, or else the one heard.
    pub fn into_model(mut self) -> Box<dyn NoiseSuppressor> {
        match self.pending.take() {
            Some(p) => p.ns,
            None => self.active,
        }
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
        if self.pending.is_none() && self.leaving.is_none() {
            self.active.process_frame(frame);
            return;
        }
        self.dry = *frame;
        self.active.process_frame(frame);
        let fade = self.config.fade_frames;

        if let Some((old, k)) = self.leaving.as_mut() {
            // The leaving model's output, fading into the stand-in's.
            self.wet = self.dry;
            old.process_frame(&mut self.wet);
            let stand_in = *frame;
            *frame = self.wet;
            crossfade(frame, &stand_in, *k, fade);
            *k += 1;
            if *k >= fade {
                let (old, _) = self.leaving.take().expect("leaving");
                self.retire(old);
            }
        }

        let Some(pending) = self.pending.as_mut() else {
            return;
        };
        self.wet = self.dry;
        pending.ns.process_frame(&mut self.wet);
        let k = pending.frames_done;
        let warmup = pending.warmup;
        if k >= warmup && fade > 0 {
            crossfade(frame, &self.wet, k - warmup, fade);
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
}
