//! DPDFNet (Ceva, Apache-2.0 code and weights), 48 kHz "hr" ONNX models run
//! with tract.
//!
//! The exported graph is one streaming step: a 481-bin spectrum frame plus
//! a flat recurrent state vector in, the enhanced frame plus the next state
//! out. The STFT lives outside the graph and mirrors the upstream causal
//! `StreamEnhancer`: 960-sample Vorbis window, 480 hop, unnormalized rfft,
//! irfft / N, windowed overlap-add (the Vorbis window satisfies
//! Princen-Bradley at 50% overlap, so analysis x synthesis reconstructs
//! exactly). The model itself emits each frame four hops late (the upstream
//! offline path trims `2 * win_len` samples for that), so the end-to-end
//! latency is 480 + 4 x 480 samples.
//!
//! The intra-frame GRUs run natively ([`super::gru`]) and the broadcasting
//! element-wise ops as plain loops ([`super::broadcast`]), with the same
//! output.

use std::path::Path;
use std::sync::Arc;

use realfft::num_complex::Complex32;
use realfft::{ComplexToReal, RealFftPlanner, RealToComplex};
use tract_onnx::prelude::*;

use super::broadcast::Broadcast;
use super::gru::NativeGru;
use super::{onnx_metadata, NoiseSuppressor, NsError, NsModel, SendCell, DPDFNET_LATENCY};
use crate::frame::{Frame, FRAME_SIZE};

const WIN: usize = 960;
const BINS: usize = WIN / 2 + 1;
/// Frames a fresh model needs before its output reaches its steady level
/// (2 s). It starts by taking speech for noise: the running feature
/// normalization in the state it carries begins at the training data's
/// averages and its recurrent layers at zero. On the DNS5 headset clips its
/// speech is 14 to 26 dB under its steady level in the first 300 ms (60 dB
/// on some clips until 500 ms); from 2 s on every 100 ms window of 35 of the
/// 38 clips is within 2 dB of it.
const SETTLE_FRAMES: usize = 200;

type Plan = TypedSimplePlan<TypedModel>;
type State = TypedSimpleState<TypedModel, Plan>;

pub struct DpdfNet {
    state: SendCell<State>,
    /// Some of tract's Scans are left (their GRUs could not run natively
    /// here): they keep state between runs, which must not carry over.
    reset_states: bool,
    init_state: Tensor,
    rnn_state: Tensor,
    fft: Arc<dyn RealToComplex<f32>>,
    ifft: Arc<dyn ComplexToReal<f32>>,
    window: Vec<f32>,
    input: Vec<f32>,
    ola: Vec<f32>,
    time: Vec<f32>,
    spec: Vec<Complex32>,
    spec_in: Vec<f32>,
    fft_scratch: Vec<Complex32>,
    ifft_scratch: Vec<Complex32>,
}

fn load_err(e: impl ToString) -> NsError {
    NsError::Load {
        model: "DPDFNet",
        message: e.to_string(),
    }
}

fn meta_usize(
    meta: &std::collections::HashMap<String, String>,
    key: &str,
) -> Result<usize, NsError> {
    meta.get(key)
        .ok_or_else(|| load_err(format!("ONNX metadata is missing '{key}'")))?
        .parse()
        .map_err(load_err)
}

fn meta_floats(
    meta: &std::collections::HashMap<String, String>,
    key: &str,
) -> Result<Vec<f32>, NsError> {
    meta.get(key)
        .ok_or_else(|| load_err(format!("ONNX metadata is missing '{key}'")))?
        .split(',')
        .map(|v| v.trim().parse::<f32>().map_err(load_err))
        .collect()
}

/// Vorbis power-complementary window (upstream `vorbis_window`).
fn vorbis_window(n: usize) -> Vec<f32> {
    let half = n as f64 / 2.0;
    (0..n)
        .map(|i| {
            let s = (0.5 * std::f64::consts::PI * (i as f64 + 0.5) / half).sin();
            (0.5 * std::f64::consts::PI * s * s).sin() as f32
        })
        .collect()
}

impl DpdfNet {
    pub fn load(path: &Path) -> Result<Self, NsError> {
        Self::load_with(path, true)
    }

    /// Loads the model with its GRUs run natively and its broadcasting
    /// element-wise ops as loops wherever they give the same bits as tract
    /// on this computer (`fast`), or entirely as tract builds it.
    pub(crate) fn load_with(path: &Path, fast: bool) -> Result<Self, NsError> {
        let meta = onnx_metadata(path).map_err(load_err)?;
        if meta.get("sample_rate").map(String::as_str) != Some("48000")
            || meta.get("n_fft").map(String::as_str) != Some("960")
            || meta.get("hop_length").map(String::as_str) != Some("480")
        {
            return Err(load_err("expected a 48 kHz model with n_fft 960 / hop 480"));
        }
        let state_size = meta_usize(&meta, "state_size")?;
        let erb_size = meta_usize(&meta, "erb_norm_state_size")?;
        let spec_size = meta_usize(&meta, "spec_norm_state_size")?;
        let erb_init = meta_floats(&meta, "erb_norm_init")?;
        let spec_init = meta_floats(&meta, "spec_norm_init")?;
        if erb_init.len() != erb_size
            || spec_init.len() != spec_size
            || erb_size + spec_size > state_size
        {
            return Err(load_err("inconsistent state metadata"));
        }
        let mut init = vec![0f32; state_size];
        init[..erb_size].copy_from_slice(&erb_init);
        init[erb_size..erb_size + spec_size].copy_from_slice(&spec_init);
        let init_state = Tensor::from_shape(&[state_size], &init).map_err(load_err)?;

        let mut model = tract_onnx::onnx()
            .model_for_path(path)
            .map_err(load_err)?
            .with_input_fact(0, f32::fact([1, 1, BINS, 2]).into())
            .map_err(load_err)?
            .with_input_fact(1, f32::fact([state_size]).into())
            .map_err(load_err)?
            .into_optimized()
            .map_err(load_err)?;
        if fast {
            let (scans, native) = NativeGru::replace_scans(&mut model);
            let loops = Broadcast::replace(&mut model);
            log::info!(
                "DPDFNet: {native} of its {scans} GRU layers run natively, {loops} broadcasting \
                 ops as loops"
            );
        }
        let reset_states = model
            .nodes()
            .iter()
            .any(|n| n.op_is::<tract_onnx::tract_core::ops::scan::LirScan>());
        let plan = model.into_runnable().map_err(load_err)?;
        let state = SimpleState::new(plan).map_err(load_err)?;

        let mut planner = RealFftPlanner::<f32>::new();
        let fft = planner.plan_fft_forward(WIN);
        let ifft = planner.plan_fft_inverse(WIN);
        Ok(Self {
            state: SendCell(state),
            reset_states,
            rnn_state: init_state.clone(),
            init_state,
            fft_scratch: fft.make_scratch_vec(),
            ifft_scratch: ifft.make_scratch_vec(),
            fft,
            ifft,
            window: vorbis_window(WIN),
            input: vec![0.0; WIN],
            ola: vec![0.0; WIN],
            time: vec![0.0; WIN],
            spec: vec![Complex32::new(0.0, 0.0); BINS],
            spec_in: vec![0.0; BINS * 2],
        })
    }

    fn infer(&mut self) -> TractResult<()> {
        let spec = Tensor::from_shape(&[1, 1, BINS, 2], &self.spec_in)?;
        let state = std::mem::replace(&mut self.rnn_state, tensor0(0f32));
        // The graph carries its recurrent state explicitly (state_in ->
        // state_out). tract's Scans also keep internal state between runs of
        // one SimpleState, which would be applied on top of it and corrupt
        // the output (verified against onnxruntime), so with any of them left
        // every step starts from clean op states. The native GRUs keep none.
        if self.reset_states {
            self.state.0.reset_op_states()?;
        }
        let mut out = self
            .state
            .0
            .run(tvec!(spec.into_tvalue(), state.into_tvalue()))?;
        self.rnn_state = out.pop().expect("state output").into_tensor();
        let enhanced = out.pop().expect("spec output");
        let e = enhanced.as_slice::<f32>()?;
        for (k, c) in self.spec.iter_mut().enumerate() {
            *c = Complex32::new(e[2 * k], e[2 * k + 1]);
        }
        Ok(())
    }
}

impl NoiseSuppressor for DpdfNet {
    fn model(&self) -> NsModel {
        NsModel::DpdfNet2
    }

    fn latency_samples(&self) -> usize {
        DPDFNET_LATENCY
    }

    fn settle_frames(&self) -> usize {
        SETTLE_FRAMES
    }

    fn restart(&mut self) {
        self.rnn_state = self.init_state.clone();
        self.input.iter_mut().for_each(|v| *v = 0.0);
        self.ola.iter_mut().for_each(|v| *v = 0.0);
    }

    fn process_frame(&mut self, frame: &mut Frame) {
        // Analysis: previous hop + current hop, windowed.
        self.input.copy_within(FRAME_SIZE.., 0);
        self.input[FRAME_SIZE..].copy_from_slice(frame);
        for ((t, &x), &w) in self.time.iter_mut().zip(&self.input).zip(&self.window) {
            *t = x * w;
        }
        if self
            .fft
            .process_with_scratch(&mut self.time, &mut self.spec, &mut self.fft_scratch)
            .is_err()
        {
            return;
        }
        for (k, c) in self.spec.iter().enumerate() {
            self.spec_in[2 * k] = c.re;
            self.spec_in[2 * k + 1] = c.im;
        }
        if self.infer().is_err() {
            // Keep the stream going with an untouched spectrum.
            if self.rnn_state.len() != self.init_state.len() {
                self.rnn_state = self.init_state.clone();
            }
        }
        // Synthesis: irfft / N, window, overlap-add.
        self.spec[0].im = 0.0;
        self.spec[BINS - 1].im = 0.0;
        let _ = self
            .ifft
            .process_with_scratch(&mut self.spec, &mut self.time, &mut self.ifft_scratch);
        let norm = 1.0 / WIN as f32;
        for ((o, &t), &w) in self.ola.iter_mut().zip(&self.time).zip(&self.window) {
            *o += t * w * norm;
        }
        frame.copy_from_slice(&self.ola[..FRAME_SIZE]);
        self.ola.copy_within(FRAME_SIZE.., 0);
        self.ola[FRAME_SIZE..].iter_mut().for_each(|v| *v = 0.0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ns::{NsOptions, DPDFNET2_WEIGHTS};

    /// Noise with bursts of a harmonic tone, -30 dBFS or so: 5 s of frames.
    fn material() -> Vec<Frame> {
        let mut seed = 0x9e37_79b9_7f4a_7c15u64;
        (0..500)
            .map(|f| {
                let mut frame = [0f32; FRAME_SIZE];
                for (i, s) in frame.iter_mut().enumerate() {
                    seed ^= seed << 13;
                    seed ^= seed >> 7;
                    seed ^= seed << 17;
                    let noise = ((seed >> 40) as f32 / (1u64 << 24) as f32 - 0.5) * 0.02;
                    let t = (f * FRAME_SIZE + i) as f32 / 48_000.0;
                    let on = if (f / 40) % 2 == 0 { 1.0 } else { 0.0 };
                    let tone: f32 = (1..6)
                        .map(|h| (std::f32::consts::TAU * 180.0 * h as f32 * t).sin() / h as f32)
                        .sum();
                    *s = noise + on * 0.05 * tone;
                }
                frame
            })
            .collect()
    }

    /// With its GRU layers run natively and its broadcasting ops as loops,
    /// the whole model gives the very bits it gives as tract builds it: on
    /// this computer, and so on each CI runner.
    #[test]
    fn the_native_paths_give_the_same_output_bit_for_bit() {
        let Some(dir) = NsOptions::default().models_dir() else {
            eprintln!("skipped: DPDFNet-2's weights are not here ($FLUX_AUDIO_MODELS_DIR)");
            return;
        };
        let path = dir.join(DPDFNET2_WEIGHTS);
        if !path.is_file() {
            eprintln!("skipped: no {}", path.display());
            return;
        }
        let mut scans = DpdfNet::load_with(&path, false).unwrap();
        let mut native = DpdfNet::load_with(&path, true).unwrap();
        assert!(scans.reset_states);
        // Every one of them runs natively where tract's products are fused.
        assert_eq!(native.reset_states, !super::super::gru::supported());
        let mut heard = 0f32;
        for (i, input) in material().into_iter().enumerate() {
            let (mut a, mut b) = (input, input);
            scans.process_frame(&mut a);
            native.process_frame(&mut b);
            assert!(
                a.iter().zip(&b).all(|(x, y)| x.to_bits() == y.to_bits()),
                "frame {i} differs"
            );
            heard = heard.max(a.iter().fold(0f32, |m, v| m.max(v.abs())));
        }
        assert!(heard > 1e-3, "the model let nothing through");
    }
}
