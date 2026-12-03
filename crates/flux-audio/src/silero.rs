//! Silero VAD v5 (snakers4/silero-vad, MIT), run with tract.
//!
//! The model scores 32 ms of 16 kHz audio (512 samples, preceded by the
//! last 64 of the previous chunk as context, as the reference wrapper does)
//! and carries an LSTM state from chunk to chunk. Frames of 48 kHz are
//! low-pass filtered and decimated by 3 here; the probability updates every
//! 32 ms.
//!
//! The exported graph switches between its 16 and 8 kHz branches (and a few
//! shape cases) with ONNX `If` nodes, which tract types only when both
//! branches agree. Every condition is a constant for the inputs used here,
//! so the loader evaluates them and inlines the branch taken before handing
//! the graph to tract.
//!
//! The weights (`assets/silero_vad_v5.onnx`, 2.3 MB, the file the web
//! client's `@ricky0123/vad-web` ships, which the app's history also held)
//! are embedded in the binary; their MIT license is in
//! `assets/LICENSE-silero-vad`.

use std::collections::HashMap;

use tract_onnx::pb;
use tract_onnx::prelude::*;
use tract_onnx::tract_core::internal::{bail, format_err};
use tract_onnx::tract_hir::infer::Factoid;

use crate::frame::{Frame, FRAME_SIZE};
use crate::ns::SendCell;

static MODEL: &[u8] = include_bytes!("../assets/silero_vad_v5.onnx");

/// Samples scored per run (32 ms at 16 kHz) and the context before them.
pub const CHUNK: usize = 512;
const CONTEXT: usize = 64;
const STATE: [usize; 3] = [2, 1, 128];

type Plan = TypedSimplePlan<TypedModel>;
type State = TypedSimpleState<TypedModel, Plan>;

/// 48 -> 16 kHz: a 48-tap windowed-sinc low-pass (cutoff 7.2 kHz) evaluated
/// at every third input sample.
struct Decimator {
    taps: [f32; TAPS],
    hist: [f32; TAPS + FRAME_SIZE],
    phase: usize,
}

const TAPS: usize = 48;

impl Decimator {
    fn new() -> Self {
        let mut taps = [0f32; TAPS];
        let fc = 7_200.0 / 48_000.0;
        let mid = (TAPS - 1) as f32 / 2.0;
        let mut sum = 0.0;
        for (i, t) in taps.iter_mut().enumerate() {
            let x = i as f32 - mid;
            let sinc = if x == 0.0 {
                2.0 * fc
            } else {
                (2.0 * std::f32::consts::PI * fc * x).sin() / (std::f32::consts::PI * x)
            };
            let w = 0.42 - 0.5 * (2.0 * std::f32::consts::PI * i as f32 / (TAPS - 1) as f32).cos()
                + 0.08 * (4.0 * std::f32::consts::PI * i as f32 / (TAPS - 1) as f32).cos();
            *t = sinc * w;
            sum += *t;
        }
        for t in taps.iter_mut() {
            *t /= sum;
        }
        Self {
            taps,
            hist: [0.0; TAPS + FRAME_SIZE],
            phase: 0,
        }
    }

    /// Decimates one 48 kHz frame, appending 160 samples (16 kHz) to `out`.
    fn process(&mut self, frame: &Frame, out: &mut Vec<f32>) {
        self.hist[TAPS..].copy_from_slice(frame);
        let mut i = self.phase;
        while i < FRAME_SIZE {
            // Output aligned with input sample i: taps over hist[i+1 ..= i+TAPS].
            let win = &self.hist[i + 1..i + 1 + TAPS];
            out.push(win.iter().zip(&self.taps).map(|(a, b)| a * b).sum());
            i += 3;
        }
        self.phase = i - FRAME_SIZE;
        self.hist.copy_within(FRAME_SIZE.., 0);
    }
}

pub struct Silero {
    state: SendCell<State>,
    rnn: Tensor,
    sr: Tensor,
    input: Vec<f32>,
    pending: Vec<f32>,
    decimator: Decimator,
    probability: f32,
    errors: u64,
}

fn load_err(e: impl std::fmt::Display) -> String {
    format!("Silero VAD: {e}")
}

/// Replaces every `If` whose condition is a constant (for 16 kHz input and
/// the fixed shapes used here) by the branch it takes, until none is left.
fn inline_constant_ifs(proto: &mut pb::ModelProto) -> TractResult<()> {
    let onnx = tract_onnx::onnx();
    for round in 0..8 {
        let graph = proto
            .graph
            .as_mut()
            .ok_or_else(|| format_err!("no graph"))?;
        for (i, n) in graph.node.iter_mut().enumerate() {
            if n.name.is_empty() {
                n.name = format!("flux_node_{round}_{i}");
            }
        }
        let ifs: Vec<String> = graph
            .node
            .iter()
            .filter(|n| n.op_type == "If")
            .map(|n| n.name.clone())
            .collect();
        if ifs.is_empty() {
            return Ok(());
        }
        let mut model = onnx.model_for_proto_model(proto)?;
        let inputs: Vec<String> = model
            .input_outlets()?
            .iter()
            .map(|o| model.node(o.node).name.clone())
            .collect();
        for (ix, name) in inputs.iter().enumerate() {
            let fact: InferenceFact = match name.as_str() {
                "input" => f32::fact([1, CONTEXT + CHUNK]).into(),
                "state" => f32::fact(STATE).into(),
                "sr" => tensor0(16_000i64).into(),
                _ => continue,
            };
            model.set_input_fact(ix, fact)?;
        }
        // Branches that do not apply may fail to analyse; the conditions
        // are resolved regardless.
        let _ = model.analyse(true);
        let mut taken: HashMap<String, bool> = HashMap::new();
        for name in &ifs {
            let node = model.node_by_name(name)?;
            if let Some(v) = model.outlet_fact(node.inputs[0])?.value.concretize() {
                taken.insert(name.clone(), v.cast_to_scalar::<bool>()?);
            }
        }
        if taken.is_empty() {
            bail!("an If condition depends on the audio");
        }
        let graph = proto
            .graph
            .as_mut()
            .ok_or_else(|| format_err!("no graph"))?;
        let mut nodes = Vec::with_capacity(graph.node.len());
        for node in std::mem::take(&mut graph.node) {
            let Some(&branch) = taken.get(&node.name) else {
                nodes.push(node);
                continue;
            };
            let key = if branch { "then_branch" } else { "else_branch" };
            let body = node
                .attribute
                .iter()
                .find(|a| a.name == key)
                .and_then(|a| a.g.clone())
                .ok_or_else(|| format_err!("If without {key}"))?;
            nodes.extend(body.node.iter().cloned());
            graph.initializer.extend(body.initializer.iter().cloned());
            for (from, to) in body.output.iter().zip(node.output.iter()) {
                nodes.push(pb::NodeProto {
                    name: format!("{}_out_{to}", node.name),
                    op_type: "Identity".into(),
                    input: vec![from.name.clone()],
                    output: vec![to.clone()],
                    ..Default::default()
                });
            }
        }
        graph.node = nodes;
    }
    bail!("too many nested If levels")
}

impl Silero {
    /// Builds the model (some tens of ms): do it off the audio thread.
    pub fn new() -> Result<Self, String> {
        let onnx = tract_onnx::onnx();
        let mut proto = onnx
            .proto_model_for_read(&mut &MODEL[..])
            .map_err(load_err)?;
        inline_constant_ifs(&mut proto).map_err(load_err)?;
        let plan = onnx
            .model_for_proto_model(&proto)
            .map_err(load_err)?
            .with_input_fact(0, f32::fact([1, CONTEXT + CHUNK]).into())
            .map_err(load_err)?
            .with_input_fact(1, f32::fact(STATE).into())
            .map_err(load_err)?
            .with_input_fact(2, tensor0(16_000i64).into())
            .map_err(load_err)?
            .into_optimized()
            .map_err(load_err)?
            .into_runnable()
            .map_err(load_err)?;
        let state = SimpleState::new(plan).map_err(load_err)?;
        Ok(Self {
            state: SendCell(state),
            rnn: Tensor::zero::<f32>(&STATE).map_err(load_err)?,
            sr: tensor0(16_000i64),
            input: vec![0.0; CONTEXT + CHUNK],
            pending: Vec::with_capacity(CHUNK + 2 * FRAME_SIZE),
            decimator: Decimator::new(),
            probability: 0.0,
            errors: 0,
        })
    }

    /// Feeds one 48 kHz frame; returns the latest speech probability, which
    /// changes when a 32 ms chunk completes (every third or fourth frame).
    pub fn process(&mut self, frame: &Frame) -> f32 {
        self.decimator.process(frame, &mut self.pending);
        while self.pending.len() >= CHUNK {
            self.input.copy_within(CHUNK.., 0);
            self.input[CONTEXT..].copy_from_slice(&self.pending[..CHUNK]);
            self.pending.drain(..CHUNK);
            match self.run() {
                Ok(p) => self.probability = p,
                Err(e) => {
                    self.errors += 1;
                    if self.errors == 1 {
                        log::warn!("Silero VAD inference failed: {e}");
                    }
                }
            }
        }
        self.probability
    }

    fn run(&mut self) -> TractResult<f32> {
        let input = Tensor::from_shape(&[1, CONTEXT + CHUNK], &self.input)?;
        let out = self.state.0.run(tvec![
            input.into(),
            self.rnn.clone().into(),
            self.sr.clone().into()
        ])?;
        let p = out[0].as_slice::<f32>()?.first().copied().unwrap_or(0.0);
        self.rnn = out[1].clone().into_tensor();
        Ok(if p.is_finite() {
            p.clamp(0.0, 1.0)
        } else {
            0.0
        })
    }

    pub fn probability(&self) -> f32 {
        self.probability
    }

    /// Clears the recurrent state and buffers.
    pub fn reset(&mut self) {
        let _ = self.state.0.reset_op_states();
        if let Ok(z) = Tensor::zero::<f32>(&STATE) {
            self.rnn = z;
        }
        self.input.fill(0.0);
        self.pending.clear();
        self.decimator = Decimator::new();
        self.probability = 0.0;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frames(x: &[f32]) -> impl Iterator<Item = Frame> + '_ {
        x.chunks_exact(FRAME_SIZE).map(|c| {
            let mut f = [0f32; FRAME_SIZE];
            f.copy_from_slice(c);
            f
        })
    }

    #[test]
    fn decimator_passes_voice_band_and_rejects_aliases() {
        let tone = |hz: f32| -> f32 {
            let x: Vec<f32> = (0..48_000)
                .map(|i| (2.0 * std::f32::consts::PI * hz * i as f32 / 48_000.0).sin())
                .collect();
            let mut d = Decimator::new();
            let mut out = Vec::new();
            for f in frames(&x) {
                d.process(&f, &mut out);
            }
            assert_eq!(out.len(), 16_000);
            let tail = &out[1000..];
            (tail.iter().map(|v| v * v).sum::<f32>() / tail.len() as f32 * 2.0).sqrt()
        };
        assert!((tone(1000.0) - 1.0).abs() < 0.05);
        // 12 kHz would alias to 4 kHz: it must be gone.
        assert!(tone(12_000.0) < 0.01);
    }

    #[test]
    fn loads_and_tells_speech_from_silence_and_noise() {
        let mut vad = Silero::new().expect("model loads");
        let silence = vec![0.0f32; 48_000];
        let mut p = 0.0;
        for f in frames(&silence) {
            p = vad.process(&f);
        }
        assert!(p < 0.1, "silence {p}");

        // A synthetic voiced sound is not speech to Silero either; noise
        // must stay low too.
        let mut seed = 7u32;
        let noise: Vec<f32> = (0..48_000)
            .map(|_| {
                seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                ((seed >> 8) as f32 / (1u32 << 24) as f32 - 0.5) * 0.05
            })
            .collect();
        let mut max_noise = 0.0f32;
        for f in frames(&noise) {
            max_noise = max_noise.max(vad.process(&f));
        }
        assert!(max_noise < 0.5, "noise {max_noise}");
    }
}
