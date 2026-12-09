//! End-to-end tests for flux-audio: framing, model switching, kept models,
//! numerical safety, latency reporting and echo cancellation.
//!
//! The DPDFNet-2 cases need its weights (see `scripts/fetch-dpdfnet.sh`) in
//! `$FLUX_AUDIO_MODELS_DIR`; without them that model is skipped.

mod support;

use std::sync::{Arc, Mutex};

use flux_audio::engine::{EngineConfig, VoiceEngine, AEC_FRONT_LATENCY};
use flux_audio::frame::{power_db, Frame, FrameAssembler, FRAME_SIZE, SAMPLE_RATE};
use flux_audio::ns::{CrossfadeConfig, NoiseSuppressor, NsModel, NsOptions, SuppressorSlot};
use support::{erle_db, estimate_delay, estimate_latency, max_step, Rng};

fn opts() -> NsOptions {
    NsOptions::default()
}

/// The models this machine can build (DPDFNet-2 only with its weights).
fn available() -> Vec<NsModel> {
    NsModel::ALL
        .into_iter()
        .filter(|m| m.is_available(&opts()))
        .collect()
}

fn noisy_speech(seconds: f32, seed: u64) -> Vec<f32> {
    let n = (seconds * SAMPLE_RATE as f32) as usize;
    let speech = support::speech_like(n, seed);
    let noise: Vec<f32> = support::pink_noise(n, 1.0, seed + 1)
        .iter()
        .zip(support::clicks(n, 4.0, 3.0, seed + 2))
        .map(|(p, c)| p + c)
        .collect();
    support::mix_at_snr(&speech, &noise, 10.0)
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
    let models = available();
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
    // Each switch waits for the incoming model to settle (up to 3 s).
    let input = noisy_speech(2.0 + models.len() as f32 * 3.6, 21);
    let mut out = Vec::new();
    let mut pending = models.clone();
    let mut seen = Vec::new();
    let mut since_switch = 0;
    let mut switching = false;
    for chunk in input.chunks_exact(FRAME_SIZE) {
        since_switch += 1;
        if since_switch >= 60 && !switching {
            if let Some(m) = pending.pop() {
                controller.install_suppressor(m.build(&opts()).unwrap()).unwrap();
                since_switch = 0;
            }
        }
        let mut f: Frame = chunk.try_into().unwrap();
        let st = engine.process_capture(&mut f);
        switching = st.switching;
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

// ------------------------------------------- starts, kept models, settling

/// The models that start too quiet and need time to settle (built only when
/// their weights are here).
fn settling_models() -> Vec<NsModel> {
    [NsModel::DpdfNet2]
        .into_iter()
        .filter(|m| m.is_available(&opts()))
        .collect()
}

fn run_engine(engine: &mut VoiceEngine, input: &[f32]) -> Vec<f32> {
    let mut out = Vec::with_capacity(input.len());
    for chunk in input.chunks_exact(FRAME_SIZE) {
        let mut f: Frame = chunk.try_into().unwrap();
        engine.process_capture(&mut f);
        out.extend_from_slice(&f);
    }
    out
}

fn bit_identical(a: &[f32], b: &[f32]) -> bool {
    a.len() == b.len() && a.iter().zip(b).all(|(x, y)| x.to_bits() == y.to_bits())
}

/// A model that keeps a copy of everything it outputs.
struct Recorded {
    ns: Box<dyn NoiseSuppressor>,
    out: Arc<Mutex<Vec<f32>>>,
}

impl NoiseSuppressor for Recorded {
    fn model(&self) -> NsModel {
        self.ns.model()
    }
    fn latency_samples(&self) -> usize {
        self.ns.latency_samples()
    }
    fn settle_frames(&self) -> usize {
        self.ns.settle_frames()
    }
    fn process_frame(&mut self, frame: &mut Frame) {
        self.ns.process_frame(frame);
        self.out.lock().unwrap().extend_from_slice(frame);
    }
}

/// A stand-in model that keeps the loudest frame it is handed.
struct Loudest(Arc<Mutex<f32>>);

impl NoiseSuppressor for Loudest {
    fn model(&self) -> NsModel {
        NsModel::DpdfNet2
    }
    fn latency_samples(&self) -> usize {
        0
    }
    fn process_frame(&mut self, frame: &mut Frame) {
        let mut loudest = self.0.lock().unwrap();
        *loudest = loudest.max(power_db(frame));
    }
}

/// AGC2 runs in front of the noise model, as Discord's chain has it, so it
/// hears the room's noise, which caps how far it raises a voice. Behind the
/// model it heard none and raised every voice to its target: everyone
/// sounded louder than in Discord, by up to 15 dB on a noisy mic. Here the
/// model is handed AGC2's output: a quiet voice arrives already raised.
#[test]
fn the_gain_control_hears_the_room_before_the_noise_model() {
    let mut input = noisy_speech(3.0, 41);
    let rms = (input.iter().map(|s| s * s).sum::<f32>() / input.len() as f32).sqrt();
    // About -45 dBFS: a quiet mic, which AGC2 (starting at +15 dB) raises.
    let scale = 10f32.powf(-45.0 / 20.0) / rms.max(1e-9);
    input.iter_mut().for_each(|s| *s *= scale);
    let input_loudest = input
        .chunks_exact(FRAME_SIZE)
        .map(|chunk| power_db(&Frame::try_from(chunk).unwrap()))
        .fold(f32::MIN, f32::max);

    let config = EngineConfig {
        echo_cancellation: false,
        auto_gain: true,
        limiter: false,
        ..Default::default()
    };
    let loudest = Arc::new(Mutex::new(f32::MIN));
    let mut engine = VoiceEngine::with_suppressor(config, Box::new(Loudest(loudest.clone())));
    run_engine(&mut engine, &input);
    let handed = *loudest.lock().unwrap();
    assert!(
        handed > input_loudest + 6.0,
        "the model was handed {handed:.1} dBFS at most, the input peaked at {input_loudest:.1}"
    );
}

/// The active level of `samples` (frames over -60 dBFS), in dBFS.
fn active_level(samples: &[f32]) -> f32 {
    let frames: Vec<f32> = samples
        .chunks_exact(FRAME_SIZE)
        .map(|chunk| power_db(&Frame::try_from(chunk).unwrap()))
        .filter(|&db| db > -60.0)
        .collect();
    let mean = frames.iter().map(|db| 10f32.powf(db / 10.0)).sum::<f32>() / frames.len().max(1) as f32;
    10.0 * mean.max(1e-12).log10()
}

/// A call starts at the level the last one ended at: AGC2 is kept from one
/// stream for the next. A fresh one starts 15 dB up and comes down at most
/// 6 dB a second, so a loud mic opened each call several dB louder than it
/// went on.
#[test]
fn a_kept_gain_control_starts_where_the_last_call_ended() {
    let mut speech = noisy_speech(6.0, 43);
    let rms = (speech.iter().map(|s| s * s).sum::<f32>() / speech.len() as f32).sqrt();
    // A loud mic, about -20 dBFS: AGC2 settles well under its starting gain.
    let scale = 10f32.powf(-20.0 / 20.0) / rms.max(1e-9);
    speech.iter_mut().for_each(|s| *s *= scale);
    let config = || EngineConfig {
        echo_cancellation: false,
        auto_gain: true,
        limiter: false,
        noise_model: NsModel::Off,
        ..Default::default()
    };
    let off = || NsModel::Off.build(&opts()).unwrap();
    let first_second = SAMPLE_RATE as usize;

    // The first call: its opening second, then the same speech again once settled (the level
    // the opening should have had).
    let mut first = VoiceEngine::with_suppressor(config(), off());
    let opening = run_engine(&mut first, &speech);
    let fresh_start = active_level(&opening[..first_second]);
    let again = run_engine(&mut first, &speech[..first_second]);
    let settled = active_level(&again);
    assert!(fresh_start > settled + 3.0, "a fresh start: {fresh_start:.1} dBFS, settled {settled:.1}");

    let gain = first.take_gain().expect("gain control on");
    let mut second = VoiceEngine::with_suppressor(config(), off());
    second.keep_gain(gain);
    let next = run_engine(&mut second, &speech[..first_second]);
    let kept_start = active_level(&next);
    eprintln!("opening second: fresh {fresh_start:.1} dBFS, settled {settled:.1}, kept {kept_start:.1}");
    assert!(
        (kept_start - settled).abs() < 1.5,
        "the next call opens at {kept_start:.1} dBFS, settled is {settled:.1}"
    );

    // With gain control off, nothing is kept or put back.
    let mut plain = VoiceEngine::with_suppressor(EngineConfig { auto_gain: false, ..config() }, off());
    assert!(plain.take_gain().is_none());
}

/// A call (or the mic test) starts with its noise model heard from the
/// first frame, settled or not: what the engine sends is the model's own
/// output, frame for frame, with nothing standing in for it.
#[test]
fn a_call_starts_with_its_model_heard() {
    let input = noisy_speech(3.0, 31);
    for m in available() {
        // AEC3, AGC2 and the limiter off: the engine's output is the model's.
        let config = EngineConfig {
            echo_cancellation: false,
            auto_gain: false,
            limiter: false,
            noise_model: m,
            ..Default::default()
        };
        let heard = Arc::new(Mutex::new(Vec::new()));
        let ns = Box::new(Recorded {
            ns: m.build(&opts()).unwrap(),
            out: heard.clone(),
        });
        let mut engine = VoiceEngine::with_suppressor(config, ns);
        let mut out = Vec::new();
        for chunk in input.chunks_exact(FRAME_SIZE) {
            let mut f: Frame = chunk.try_into().unwrap();
            let st = engine.process_capture(&mut f);
            assert_eq!(st.model, m);
            assert!(!st.switching, "{m}");
            out.extend_from_slice(&f);
        }
        assert!(bit_identical(&out, &heard.lock().unwrap()), "{m}");
    }
}

/// A model built ahead of a call (at launch) or kept from one stream for the
/// next starts the stream exactly as the engine's own build would: nothing
/// of a last stream carries over.
#[test]
fn a_kept_model_starts_like_a_new_one() {
    let earlier = noisy_speech(2.0, 35);
    let input = noisy_speech(4.0, 36);
    for m in available() {
        let config = || EngineConfig {
            echo_cancellation: false,
            noise_model: m,
            ..Default::default()
        };
        let fresh = run_engine(&mut VoiceEngine::new(config()).unwrap(), &input);
        let ahead = VoiceEngine::build_model(&config()).unwrap();
        assert_eq!(ahead.model(), m);
        let mut started = VoiceEngine::with_suppressor(config(), ahead);
        assert!(bit_identical(&run_engine(&mut started, &input), &fresh), "{m}");
        let mut first = VoiceEngine::new(config()).unwrap();
        run_engine(&mut first, &earlier);
        let kept = first.into_suppressor();
        assert_eq!(kept.model(), m);
        let mut again = VoiceEngine::with_suppressor(config(), kept);
        assert!(bit_identical(&run_engine(&mut again, &input), &fresh), "{m}");
    }
}

/// A switch keeps the current model heard until the new one has settled,
/// then hands over to exactly what the new model alone would output.
#[test]
fn a_switch_hands_over_a_settled_model() {
    let input = noisy_speech(5.0, 37);
    let at = 50;
    let cfg = CrossfadeConfig::default();
    for m in settling_models() {
        let mut incoming = Some(m.build(&opts()).unwrap());
        let settle = incoming.as_ref().unwrap().settle_frames();
        assert!(settle > cfg.warmup_frames, "{m}: settles in {settle} frames");
        let mut slot = SuppressorSlot::new(Box::new(GainDelay::new(1.0, 0)), cfg);
        let mut out = Vec::new();
        for (k, chunk) in input.chunks_exact(FRAME_SIZE).enumerate() {
            if k == at {
                slot.install(incoming.take().unwrap());
            }
            let mut f: Frame = chunk.try_into().unwrap();
            slot.process(&mut f);
            out.extend_from_slice(&f);
            // Until the frame that ends the crossfade.
            let switching = (at..at + settle + cfg.fade_frames - 1).contains(&k);
            assert_eq!(slot.is_switching(), switching, "{m}, frame {k}");
        }
        assert_eq!(slot.active_model(), m);
        let reference = run_suppressor(
            m.build(&opts()).unwrap().as_mut(),
            &input[at * FRAME_SIZE..],
        );
        let from = (settle + cfg.fade_frames) * FRAME_SIZE;
        assert!(
            bit_identical(&out[at * FRAME_SIZE + from..], &reference[from..]),
            "{m}"
        );
    }
}

/// Turning noise suppression off hands over after the shortest warm-up
/// (off has nothing to settle): the model stays heard for those 200 ms,
/// then the input passes through untouched.
#[test]
fn turning_noise_suppression_off_takes_the_shortest_warm_up() {
    let input = noisy_speech(3.0, 39);
    let at = 50;
    let cfg = CrossfadeConfig::default();
    let mut slot = SuppressorSlot::new(Box::new(GainDelay::new(0.5, 0)), cfg);
    let mut out = Vec::new();
    for (k, chunk) in input.chunks_exact(FRAME_SIZE).enumerate() {
        if k == at {
            slot.install(NsModel::Off.build(&opts()).unwrap());
        }
        let mut f: Frame = chunk.try_into().unwrap();
        slot.process(&mut f);
        out.extend_from_slice(&f);
        let switching = (at..at + cfg.warmup_frames + cfg.fade_frames - 1).contains(&k);
        assert_eq!(slot.is_switching(), switching, "frame {k}");
    }
    // The old model (half gain here) until the crossfade, then the input.
    let fade_start = (at + cfg.warmup_frames) * FRAME_SIZE;
    let halved: Vec<f32> = input[..fade_start].iter().map(|v| v * 0.5).collect();
    assert!(bit_identical(&out[..fade_start], &halved));
    let from = (at + cfg.warmup_frames + cfg.fade_frames) * FRAME_SIZE;
    assert!(bit_identical(&out[from..], &input[from..out.len()]));
}

// ------------------------------------------------------ numerical safety

#[test]
fn models_never_emit_nan_or_inf() {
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
    for m in available() {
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
    let speech = support::speech_like(n, 7);
    let noise = support::pink_noise(n, 0.003, 8);
    let probe: Vec<f32> = speech.iter().zip(&noise).map(|(s, w)| s + w).collect();
    let out = run_suppressor(ns, &probe);
    let skip = SAMPLE_RATE as usize;
    let xc = estimate_delay(&probe[skip..], &out[skip..], 9600);
    let refined = estimate_latency(&probe[skip..], &out[skip..], 9600).map(|v| v.0);
    (xc.lag, xc.correlation, refined)
}

#[test]
fn reported_latency_matches_measurement() {
    for m in available() {
        let mut ns = m.build(&opts()).unwrap();
        let reported = ns.latency_samples();
        assert_eq!(
            reported,
            m.latency_samples(),
            "{m}: instance and registry disagree"
        );
        let (lag, r, refined) = measured_latency(ns.as_mut());
        // Cross-correlation is exact when the output tracks the input
        // closely; the phase-slope refinement when the suppressor reshapes
        // the spectrum. Either must land within 3 samples.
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
    let mut engine = VoiceEngine::new(EngineConfig {
        echo_cancellation: true,
        auto_gain: false,
        limiter: false,
        noise_model: NsModel::Off,
        ..Default::default()
    })
    .unwrap();
    assert_eq!(engine.latency_samples(), AEC_FRONT_LATENCY);
    let n = SAMPLE_RATE as usize * 8;
    let probe = support::white_noise(n, 0.05, 4);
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
    let far = support::speech_like(n, 31);
    // Loudspeaker -> room -> microphone: 60 ms acoustic + device delay,
    // reverberant tail, -6 dB coupling, plus a quiet noise floor.
    let rir = support::room_impulse_response(SAMPLE_RATE as usize / 5, 0.25, 32);
    let delay = SAMPLE_RATE as usize * 60 / 1000;
    let mut delayed = vec![0.0f32; n];
    delayed[delay..].copy_from_slice(&far[..n - delay]);
    let echo = support::convolve(&delayed, &rir);
    let floor = support::white_noise(n, 0.0005, 33);
    let mic: Vec<f32> = echo.iter().zip(&floor).map(|(e, w)| 0.5 * e + w).collect();

    let mut engine = VoiceEngine::new(EngineConfig {
        echo_cancellation: aec,
        auto_gain: false,
        limiter: false,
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
    let n = SAMPLE_RATE as usize * 8;
    let far = support::speech_like(n, 41);
    let delay = SAMPLE_RATE as usize * 40 / 1000;
    let mut mic = vec![0.0f32; n];
    for i in delay..n {
        mic[i] = 0.4 * far[i - delay];
    }
    let mut engine = VoiceEngine::new(EngineConfig {
        echo_cancellation: true,
        auto_gain: false,
        limiter: false,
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

/// DPDFNet-2 is the default and nothing stands in for it: without its
/// weights the engine and a build ahead fail and say why, and the caller
/// decides what the stream does (the desktop app goes on without noise
/// suppression). Ids of models that are gone no longer parse.
#[test]
fn dpdfnet2_is_the_default_with_no_stand_in() {
    assert_eq!(EngineConfig::default().noise_model, NsModel::DpdfNet2);
    let missing = NsOptions {
        models_dir: Some("/nonexistent-flux-models".into()),
    };
    let config = EngineConfig {
        ns_options: missing,
        ..Default::default()
    };
    let missing_weights = |e: flux_audio::EngineError| {
        matches!(
            e,
            flux_audio::EngineError::Ns(flux_audio::NsError::MissingWeights(_))
        )
    };
    assert!(VoiceEngine::new(config.clone()).is_err_and(missing_weights));
    assert!(VoiceEngine::build_model(&config).is_err_and(missing_weights));
    // Off always builds.
    let off = VoiceEngine::new(EngineConfig {
        noise_model: NsModel::Off,
        ..config
    })
    .unwrap();
    assert_eq!(off.noise_model(), NsModel::Off);
    assert_eq!(NsModel::ALL, [NsModel::Off, NsModel::DpdfNet2]);
    assert_eq!("dpdfnet2".parse(), Ok(NsModel::DpdfNet2));
    assert_eq!("none".parse(), Ok(NsModel::Off));
    for gone in ["deepfilternet3", "dfn3", "rnnoise", "webrtc"] {
        assert!(gone.parse::<NsModel>().is_err(), "{gone}");
    }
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

// -------------------------------------------------------- speech detection

#[test]
fn speech_detector_tracks_speech_and_silence() {
    let n = SAMPLE_RATE as usize * 6;
    let mut input = vec![0.0f32; n];
    // 2 s silence-ish noise, 2 s speech, 2 s noise.
    let speech = support::speech_like(SAMPLE_RATE as usize * 2, 61);
    let noise = support::pink_noise(n, 0.002, 62);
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
