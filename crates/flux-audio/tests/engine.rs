//! End-to-end tests for flux-audio: framing, model switching, numerical
//! safety, latency reporting, echo cancellation and real-time budgets.
//!
//! Run in release mode (`cargo test --release -p flux-audio`); the neural
//! models are far too slow unoptimized and the real-time test only asserts
//! budgets in optimized builds. DPDFNet tests need the weights (see
//! `scripts/fetch-dpdfnet.sh`) in `$FLUX_AUDIO_MODELS_DIR`; without them those
//! models are skipped.

use std::sync::Mutex;
use std::time::Instant;

use flux_audio::analysis::{
    erle_db, estimate_delay, estimate_latency, max_step, percentile, power_db,
};
use flux_audio::engine::{EngineConfig, VoiceEngine, AEC_FRONT_LATENCY};
use flux_audio::frame::{Frame, FrameAssembler, HopAdapter, SampleFifo, FRAME_SIZE, SAMPLE_RATE};
use flux_audio::ns::{
    CrossfadeConfig, ModelAdapter, NativeModel, NoiseSuppressor, NsModel, NsOptions, SuppressorSlot,
};
use flux_audio::synth::{self, Rng};

/// Heavy tests run one at a time so the timing test is not disturbed.
static HEAVY: Mutex<()> = Mutex::new(());

fn heavy() -> std::sync::MutexGuard<'static, ()> {
    HEAVY.lock().unwrap_or_else(|e| e.into_inner())
}

fn opts() -> NsOptions {
    NsOptions::default()
}

fn available_realtime() -> Vec<NsModel> {
    NsModel::ALL
        .into_iter()
        .filter(|m| m.is_available(&opts()) && m.is_realtime())
        .collect()
}

fn noisy_speech(seconds: f32, seed: u64) -> Vec<f32> {
    let n = (seconds * SAMPLE_RATE as f32) as usize;
    let speech = synth::speech_like(n, seed);
    let noise: Vec<f32> = synth::pink_noise(n, 1.0, seed + 1)
        .iter()
        .zip(synth::clicks(n, 4.0, 3.0, seed + 2))
        .map(|(p, c)| p + c)
        .collect();
    synth::mix_at_snr(&speech, &noise, 10.0)
}

fn run_suppressor(ns: &mut dyn NoiseSuppressor, input: &[f32]) -> Vec<f32> {
    let mut out = Vec::with_capacity(input.len());
    for chunk in input.chunks(FRAME_SIZE) {
        let mut f: Frame = [0.0; FRAME_SIZE];
        f[..chunk.len()].copy_from_slice(chunk);
        ns.process_frame(&mut f);
        out.extend_from_slice(&f[..chunk.len()]);
    }
    out
}

// ---------------------------------------------------------- thread safety

#[test]
fn handles_can_move_to_their_threads() {
    fn assert_send<T: Send>() {}
    fn assert_send_sync<T: Send + Sync>() {}
    assert_send::<VoiceEngine>(); // audio thread
    assert_send::<flux_audio::RenderSink>(); // playback thread
    assert_send::<flux_audio::EngineController>(); // control thread
    assert_send_sync::<flux_audio::EngineStats>(); // UI thread(s)
    assert_send::<Box<dyn NoiseSuppressor>>(); // built off-thread, installed live
}

// ---------------------------------------------------------------- framing

#[test]
fn frame_assembler_reassembles_arbitrary_chunks() {
    let mut rng = Rng::new(5);
    let input: Vec<f32> = (0..48_000).map(|i| i as f32).collect();
    let mut asm = FrameAssembler::new();
    let mut out = Vec::new();
    let mut pos = 0;
    while pos < input.len() {
        let n = ((rng.uniform() * 1000.0) as usize + 1).min(input.len() - pos);
        asm.push(&input[pos..pos + n], |f| out.extend_from_slice(f));
        pos += n;
    }
    assert_eq!(out.len(), input.len() / FRAME_SIZE * FRAME_SIZE);
    assert_eq!(&out[..], &input[..out.len()]);
    assert_eq!(asm.pending(), input.len() % FRAME_SIZE);
}

#[test]
fn sample_fifo_wraps_correctly() {
    let mut fifo = SampleFifo::with_capacity(7);
    let mut next = 0.0f32;
    let mut expect = 0.0f32;
    for round in 0..50 {
        let n = 1 + round % 5;
        let data: Vec<f32> = (0..n).map(|i| next + i as f32).collect();
        next += n as f32;
        fifo.push(&data);
        let mut out = vec![0.0; n];
        fifo.pop(&mut out);
        for v in out {
            assert_eq!(v, expect);
            expect += 1.0;
        }
    }
}

#[test]
fn hop_adapter_is_exact_identity_with_reported_delay() {
    for hop in [320usize, 512, 160, 441, 480, 960] {
        let mut ad = HopAdapter::new(FRAME_SIZE, hop);
        let input: Vec<f32> = (0..FRAME_SIZE * 40)
            .map(|i| (i as f32 * 0.37).sin())
            .collect();
        let mut out = Vec::new();
        for chunk in input.chunks(FRAME_SIZE) {
            let mut f = chunk.to_vec();
            ad.process(&mut f, |i, o| {
                assert_eq!(i.len(), hop);
                o.copy_from_slice(i)
            });
            out.extend(f);
        }
        let d = ad.delay();
        for n in d..out.len() {
            assert_eq!(out[n], input[n - d], "hop {hop} sample {n}");
        }
        assert!(out[..d].iter().all(|&v| v == 0.0));
    }
}

/// An identity "model" at 16 kHz with a known native latency, to exercise
/// the resampling + re-blocking adapter.
struct Identity16k {
    hop: usize,
    delay: usize,
    line: Vec<f32>,
}

impl NativeModel for Identity16k {
    fn model(&self) -> NsModel {
        NsModel::Off
    }
    fn sample_rate(&self) -> u32 {
        16_000
    }
    fn hop_size(&self) -> usize {
        self.hop
    }
    fn latency(&self) -> usize {
        self.delay
    }
    fn process_hop(&mut self, input: &[f32], output: &mut [f32]) {
        self.line.extend_from_slice(input);
        output.copy_from_slice(&self.line[..input.len()]);
        self.line.drain(..input.len());
    }
    fn reset(&mut self) {}
}

#[test]
fn adapter_runs_16k_models_with_exact_latency() {
    for (hop, delay) in [(160usize, 0usize), (256, 7), (128, 33)] {
        let model = Identity16k {
            hop,
            delay,
            line: vec![0.0; delay],
        };
        let mut ad = ModelAdapter::new(model);
        let reported = ad.latency_samples();
        // Band-limited probe (energy well below 8 kHz).
        let n = SAMPLE_RATE as usize * 2;
        let input: Vec<f32> = (0..n)
            .map(|i| {
                let t = i as f32 / SAMPLE_RATE as f32;
                0.3 * (2.0 * std::f32::consts::PI * 440.0 * t).sin()
                    + 0.2 * (2.0 * std::f32::consts::PI * 1730.0 * t).sin()
            })
            .collect();
        let out = run_suppressor(&mut ad, &input);
        let est = estimate_delay(&input, &out, 4000);
        assert_eq!(est.lag, reported, "hop {hop} delay {delay}");
        let err = (reported + 2000..n)
            .map(|i| (out[i] - input[i - reported]).abs())
            .fold(0f32, f32::max);
        assert!(err < 5e-3, "hop {hop}: reconstruction error {err}");
    }
}

// --------------------------------------------------------------- switching

/// Gain + delay suppressor for exact switching tests.
struct GainDelay {
    gain: f32,
    line: Vec<f32>,
    delay: usize,
}

impl GainDelay {
    fn new(gain: f32, delay: usize) -> Self {
        Self {
            gain,
            line: vec![0.0; delay],
            delay,
        }
    }
}

impl NoiseSuppressor for GainDelay {
    fn model(&self) -> NsModel {
        NsModel::Off
    }
    fn latency_samples(&self) -> usize {
        self.delay
    }
    fn process_frame(&mut self, frame: &mut Frame) {
        self.line.extend_from_slice(frame);
        for (o, &v) in frame.iter_mut().zip(&self.line[..FRAME_SIZE]) {
            *o = v * self.gain;
        }
        self.line.drain(..FRAME_SIZE);
    }
    fn reset(&mut self) {}
}

fn switch_max_step(fade_frames: usize) -> (f32, f32) {
    let n = SAMPLE_RATE as usize;
    let input: Vec<f32> = (0..n)
        .map(|i| 0.5 * (2.0 * std::f32::consts::PI * 220.0 * i as f32 / SAMPLE_RATE as f32).sin())
        .collect();
    let mut slot = SuppressorSlot::new(
        Box::new(GainDelay::new(1.0, 0)),
        CrossfadeConfig {
            warmup_frames: 5,
            fade_frames,
        },
    );
    let mut out = Vec::new();
    for (k, chunk) in input.chunks(FRAME_SIZE).enumerate() {
        if k == 30 {
            slot.install(Box::new(GainDelay::new(0.4, 517)));
        }
        let mut f: Frame = chunk.try_into().unwrap();
        slot.process(&mut f);
        out.extend_from_slice(&f);
    }
    assert!(!slot.is_switching());
    (max_step(&input), max_step(&out))
}

#[test]
fn switching_crossfades_without_discontinuity() {
    let (input_step, faded_step) = switch_max_step(3);
    // A raised-cosine mix of two continuous signals stays as smooth as they are.
    assert!(
        faded_step <= input_step * 1.05,
        "faded step {faded_step} vs input {input_step}"
    );
    // The same switch as a hard cut jumps (sanity check of the metric).
    let (_, cut_step) = switch_max_step(0);
    assert!(
        cut_step > input_step * 5.0,
        "hard cut step {cut_step} vs input {input_step}"
    );
}

#[test]
fn engine_switches_between_all_models_mid_stream() {
    let _g = heavy();
    let models = available_realtime();
    // AGC2 would amplify the input's own clicks past the step bound below,
    // which is about switching only.
    let mut engine = VoiceEngine::new(EngineConfig {
        echo_cancellation: false,
        auto_gain: false,
        noise_model: NsModel::Off,
        ..Default::default()
    })
    .unwrap();
    let mut controller = engine.controller().unwrap();
    let input = noisy_speech(2.0 + models.len() as f32 * 0.6, 21);
    let mut out = Vec::new();
    let mut pending = models.clone();
    let mut seen = Vec::new();
    for (k, chunk) in input.chunks_exact(FRAME_SIZE).enumerate() {
        if k > 0 && k % 60 == 0 {
            if let Some(m) = pending.pop() {
                controller.set_noise_model(m).unwrap();
            }
        }
        let mut f: Frame = chunk.try_into().unwrap();
        let st = engine.process_capture(&mut f);
        if !st.switching && seen.last() != Some(&st.model) {
            seen.push(st.model);
        }
        out.extend_from_slice(&f);
    }
    controller.collect_garbage();
    assert!(out.iter().all(|v| v.is_finite()));
    assert!(out.iter().all(|v| v.abs() <= 1.0));
    // Every requested model became active, in order.
    let mut expected = vec![NsModel::Off];
    expected.extend(models.iter().rev());
    assert_eq!(seen, expected);
    // No clicks: no step much larger than the input's own steps.
    let step = max_step(&out);
    assert!(step < max_step(&input) * 2.0 + 0.05, "max step {step}");
}

// ------------------------------------------------------ numerical safety

#[test]
fn models_never_emit_nan_or_inf() {
    let _g = heavy();
    let n = SAMPLE_RATE as usize;
    let mut rng = Rng::new(9);
    let signals: Vec<(&str, Vec<f32>)> = vec![
        ("silence", vec![0.0; n]),
        ("full-scale noise", (0..n).map(|_| rng.bipolar()).collect()),
        ("dc", vec![0.9; n]),
        (
            "square",
            (0..n)
                .map(|i| if (i / 50) % 2 == 0 { 1.0 } else { -1.0 })
                .collect(),
        ),
        (
            "impulses",
            (0..n)
                .map(|i| if i % 4800 == 0 { 1.0 } else { 0.0 })
                .collect(),
        ),
        (
            "tiny",
            (0..n).map(|i| 1e-30 * ((i % 7) as f32 - 3.0)).collect(),
        ),
    ];
    let models: Vec<NsModel> = NsModel::ALL
        .into_iter()
        .filter(|m| m.is_available(&opts()))
        .collect();
    for m in models {
        let mut ns = m.build(&opts()).unwrap();
        for (name, sig) in &signals {
            let out = run_suppressor(ns.as_mut(), sig);
            assert!(
                out.iter().all(|v| v.is_finite()),
                "{m} produced NaN/inf on {name}"
            );
        }
    }
    // The engine also scrubs NaN/inf coming from a broken device.
    let mut engine = VoiceEngine::new(EngineConfig {
        echo_cancellation: false,
        ..Default::default()
    })
    .unwrap();
    for k in 0..100 {
        let mut f: Frame = [0.1; FRAME_SIZE];
        f[k % FRAME_SIZE] = f32::NAN;
        f[(k * 7) % FRAME_SIZE] = f32::INFINITY;
        f[(k * 13) % FRAME_SIZE] = f32::NEG_INFINITY;
        engine.process_capture(&mut f);
        assert!(f.iter().all(|v| v.is_finite()));
    }
}

// ----------------------------------------------------------------- latency

fn measured_latency(ns: &mut dyn NoiseSuppressor) -> (usize, f32, Option<f64>) {
    let n = SAMPLE_RATE as usize * 8;
    let speech = synth::speech_like(n, 7);
    let noise = synth::pink_noise(n, 0.003, 8);
    let probe: Vec<f32> = speech.iter().zip(&noise).map(|(s, w)| s + w).collect();
    let out = run_suppressor(ns, &probe);
    let skip = SAMPLE_RATE as usize;
    let xc = estimate_delay(&probe[skip..], &out[skip..], 9600);
    let refined = estimate_latency(&probe[skip..], &out[skip..], 9600).map(|v| v.0);
    (xc.lag, xc.correlation, refined)
}

#[test]
fn reported_latency_matches_measurement() {
    let _g = heavy();
    let models: Vec<NsModel> = NsModel::ALL
        .into_iter()
        .filter(|m| m.is_available(&opts()))
        .collect();
    for m in models {
        let mut ns = m.build(&opts()).unwrap();
        let reported = ns.latency_samples();
        assert_eq!(
            reported,
            m.info().latency_samples,
            "{m}: instance and registry disagree"
        );
        let (lag, r, refined) = measured_latency(ns.as_mut());
        // Cross-correlation is exact for models whose output tracks the input
        // closely; the phase-slope refinement for suppressors that reshape
        // the spectrum (WebRTC NS). Either must land within 3 samples.
        let xcorr_ok = r >= 0.75 && lag.abs_diff(reported) <= 3;
        let refined_ok = refined.is_some_and(|v| (v - reported as f64).abs() <= 3.0);
        assert!(
            xcorr_ok || refined_ok,
            "{m}: reported {reported}, xcorr {lag} (r={r:.3}), refined {refined:?}"
        );
    }
}

#[test]
fn engine_latency_includes_aec_front_end() {
    let _g = heavy();
    let mut engine = VoiceEngine::new(EngineConfig {
        echo_cancellation: true,
        auto_gain: false,
        limiter: None,
        noise_model: NsModel::Off,
        ..Default::default()
    })
    .unwrap();
    assert_eq!(engine.latency_samples(), AEC_FRONT_LATENCY);
    let n = SAMPLE_RATE as usize * 8;
    let probe = synth::white_noise(n, 0.05, 4);
    let mut out = Vec::new();
    for chunk in probe.chunks_exact(FRAME_SIZE) {
        let mut f: Frame = chunk.try_into().unwrap();
        engine.process_capture(&mut f);
        out.extend_from_slice(&f);
    }
    let skip = SAMPLE_RATE as usize;
    let (lat, coherence) = estimate_latency(&probe[skip..], &out[skip..], 4800).unwrap();
    assert!(coherence > 0.8, "coherence {coherence}");
    assert!(
        (lat - AEC_FRONT_LATENCY as f64).abs() <= 3.0,
        "measured {lat}"
    );
}

// -------------------------------------------------------------------- AEC

fn echo_scenario(aec: bool) -> (f32, Vec<f32>, Vec<f32>) {
    let seconds = 10.0;
    let n = (seconds * SAMPLE_RATE as f32) as usize;
    let far = synth::speech_like(n, 31);
    // Loudspeaker -> room -> microphone: 60 ms acoustic + device delay,
    // reverberant tail, -6 dB coupling, plus a quiet noise floor.
    let rir = synth::room_impulse_response(SAMPLE_RATE as usize / 5, 0.25, 32);
    let delay = SAMPLE_RATE as usize * 60 / 1000;
    let mut delayed = vec![0.0f32; n];
    delayed[delay..].copy_from_slice(&far[..n - delay]);
    let echo = synth::convolve(&delayed, &rir);
    let floor = synth::white_noise(n, 0.0005, 33);
    let mic: Vec<f32> = echo.iter().zip(&floor).map(|(e, w)| 0.5 * e + w).collect();

    let mut engine = VoiceEngine::new(EngineConfig {
        echo_cancellation: aec,
        auto_gain: false,
        limiter: None,
        noise_model: NsModel::Off,
        stream_delay_ms: 60,
        ..Default::default()
    })
    .unwrap();
    let mut out = Vec::with_capacity(n);
    for (fc, mc) in far
        .chunks_exact(FRAME_SIZE)
        .zip(mic.chunks_exact(FRAME_SIZE))
    {
        let render: Frame = fc.try_into().unwrap();
        engine.push_render(&render);
        let mut f: Frame = mc.try_into().unwrap();
        engine.process_capture(&mut f);
        out.extend_from_slice(&f);
    }
    // Score the last 5 s, after convergence.
    let start = n / 2;
    let erle = erle_db(&mic[start..out.len()], &out[start..]);
    (erle, mic, out)
}

#[test]
fn aec_removes_known_echo() {
    let _g = heavy();
    let (erle_on, _, out_on) = echo_scenario(true);
    let (erle_off, _, _) = echo_scenario(false);
    eprintln!("echo reduction: AEC3 on {erle_on:.1} dB, off {erle_off:.1} dB");
    assert!(
        erle_off.abs() < 1.5,
        "without AEC the echo should pass through (ERLE {erle_off:.1} dB)"
    );
    assert!(
        erle_on > 20.0,
        "AEC3 should remove the echo (ERLE {erle_on:.1} dB)"
    );
    assert!(out_on.iter().all(|v| v.is_finite()));
}

#[test]
fn aec_through_render_sink_from_another_thread() {
    let _g = heavy();
    let n = SAMPLE_RATE as usize * 8;
    let far = synth::speech_like(n, 41);
    let delay = SAMPLE_RATE as usize * 40 / 1000;
    let mut mic = vec![0.0f32; n];
    for i in delay..n {
        mic[i] = 0.4 * far[i - delay];
    }
    let mut engine = VoiceEngine::new(EngineConfig {
        echo_cancellation: true,
        auto_gain: false,
        limiter: None,
        noise_model: NsModel::Off,
        ..Default::default()
    })
    .unwrap();
    let mut sink = engine.render_sink().unwrap();
    let stats = engine.stats();
    let mut out = Vec::new();
    // The playback thread pushes odd-sized chunks; capture runs here. The
    // acknowledgment keeps the test deterministic (render queued before the
    // capture frame that contains its echo).
    std::thread::scope(|s| {
        let (tx, rx) = std::sync::mpsc::sync_channel::<usize>(0);
        let (ack_tx, ack_rx) = std::sync::mpsc::sync_channel::<()>(0);
        let far_ref = &far;
        s.spawn(move || {
            while let Ok(frame_idx) = rx.recv() {
                let block = &far_ref[frame_idx * FRAME_SIZE..(frame_idx + 1) * FRAME_SIZE];
                sink.push(&block[..200]);
                sink.push(&block[200..]);
                ack_tx.send(()).unwrap();
            }
        });
        for (k, mc) in mic.chunks_exact(FRAME_SIZE).enumerate() {
            tx.send(k).unwrap();
            ack_rx.recv().unwrap();
            let mut f: Frame = mc.try_into().unwrap();
            engine.process_capture(&mut f);
            out.extend_from_slice(&f);
        }
        drop(tx);
    });
    let start = n / 2;
    let erle = erle_db(&mic[start..out.len()], &out[start..]);
    eprintln!("echo reduction via RenderSink from a playback thread: {erle:.1} dB");
    assert!(erle > 20.0, "ERLE {erle:.1} dB");
    let snap = stats.snapshot();
    assert_eq!(snap.render_dropped_samples, 0);
    assert!(snap.render_frames as usize >= n / FRAME_SIZE - 1);
    // AEC3's own figures reach the lock-free stats (for the app's echo
    // readout). Its ERL/ERLE metrics are long-term averages that lag the
    // measured reduction above, so only their presence is checked; the delay
    // estimate converges quickly.
    let echo = snap.echo;
    eprintln!("AEC3 stats: {echo:?}");
    assert!(echo.erl_db.is_some() && echo.erle_db.is_some());
    let delay = echo.delay_ms.expect("delay published");
    assert!((30..=60).contains(&delay), "reported delay {delay} ms");
}

#[test]
fn default_model_is_dpdfnet2_with_a_fallback() {
    let _g = heavy();
    assert_eq!(flux_audio::engine::default_model(), NsModel::DpdfNet2);
    let missing = NsOptions {
        models_dir: Some("/nonexistent-flux-models".into()),
        ..NsOptions::default()
    };
    // Without its weights the default engine still starts, on DeepFilterNet3.
    let engine = VoiceEngine::new(EngineConfig {
        ns_options: missing.clone(),
        ..Default::default()
    })
    .unwrap();
    assert_eq!(engine.noise_model(), NsModel::DeepFilterNet3);
    // With the fallback disabled the missing weights are an error.
    assert!(VoiceEngine::new(EngineConfig {
        ns_options: missing,
        fallback_model: None,
        ..Default::default()
    })
    .is_err());
}

#[test]
fn echo_stats_are_empty_without_echo_cancellation() {
    let mut engine = VoiceEngine::new(EngineConfig {
        echo_cancellation: false,
        auto_gain: false,
        noise_model: NsModel::Off,
        ..Default::default()
    })
    .unwrap();
    let stats = engine.stats();
    let mut f: Frame = [0.1; FRAME_SIZE];
    for _ in 0..120 {
        engine.process_capture(&mut f);
    }
    assert_eq!(stats.snapshot().echo, flux_audio::EchoSnapshot::default());
}

// --------------------------------------------------------------- real time

#[test]
fn every_realtime_model_fits_the_frame_budget() {
    let _g = heavy();
    if cfg!(debug_assertions) {
        eprintln!("skipped: real-time budgets are only meaningful in release builds");
        return;
    }
    let input = noisy_speech(10.0, 51);
    for m in available_realtime() {
        let mut ns = m.build(&opts()).unwrap();
        let _ftz = flux_audio::dsp::denormal::FlushDenormals::new();
        let mut times = Vec::new();
        for chunk in input.chunks_exact(FRAME_SIZE) {
            let mut f: Frame = chunk.try_into().unwrap();
            let t0 = Instant::now();
            ns.process_frame(&mut f);
            times.push(t0.elapsed().as_secs_f64() * 1e3);
        }
        let mean = times.iter().sum::<f64>() / times.len() as f64;
        let p99 = percentile(&times, 99.0);
        eprintln!("{m:<16} mean {mean:.3} ms  p99 {p99:.3} ms per 10 ms frame");
        // "Well under 10 ms": at most half the frame on average, 60% at p99.
        assert!(mean < 5.0, "{m}: mean {mean:.2} ms per frame");
        assert!(p99 < 6.0, "{m}: p99 {p99:.2} ms per frame");
    }
}

#[test]
fn speech_detector_tracks_speech_and_silence() {
    let _g = heavy();
    let n = SAMPLE_RATE as usize * 6;
    let mut input = vec![0.0f32; n];
    // 2 s silence-ish noise, 2 s speech, 2 s noise.
    let speech = synth::speech_like(SAMPLE_RATE as usize * 2, 61);
    let noise = synth::pink_noise(n, 0.002, 62);
    input[..n].copy_from_slice(&noise[..n]);
    let s0 = SAMPLE_RATE as usize * 2;
    for (i, v) in speech.iter().enumerate() {
        input[s0 + i] += v;
    }
    let mut engine = VoiceEngine::new(EngineConfig {
        echo_cancellation: false,
        noise_model: NsModel::Off,
        ..Default::default()
    })
    .unwrap();
    let mut active = Vec::new();
    for chunk in input.chunks_exact(FRAME_SIZE) {
        let mut f: Frame = chunk.try_into().unwrap();
        active.push(engine.process_capture(&mut f).voice_active);
    }
    let frac =
        |a: usize, b: usize| active[a..b].iter().filter(|&&v| v).count() as f32 / (b - a) as f32;
    assert!(
        frac(20, 190) < 0.1,
        "noise flagged as speech: {}",
        frac(20, 190)
    );
    assert!(frac(210, 390) > 0.6, "speech missed: {}", frac(210, 390));
    assert!(
        frac(470, 600) < 0.1,
        "trailing noise flagged as speech: {}",
        frac(470, 600)
    );
    let p = power_db(&input);
    assert!(p.is_finite());
}
