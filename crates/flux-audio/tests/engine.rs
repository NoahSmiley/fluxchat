//! End-to-end tests for flux-audio: framing, model switching and warm
//! starts, numerical safety, latency reporting and echo cancellation.
//!
//! The DPDFNet-2 cases need its weights (see `scripts/fetch-dpdfnet.sh`) in
//! `$FLUX_AUDIO_MODELS_DIR`; without them that model is skipped. The
//! start-of-call level is also checked on real noisy speech when
//! `$FLUX_AUDIO_SPEECH_DIR` holds 16-bit mono 48 kHz WAV clips (the DNS5
//! headset set).

mod support;

use flux_audio::analysis::power_db;
use flux_audio::engine::{EngineConfig, VoiceEngine, AEC_FRONT_LATENCY};
use flux_audio::frame::{Frame, FrameAssembler, FRAME_SIZE, SAMPLE_RATE};
use flux_audio::ns::{
    CrossfadeConfig, NoiseSuppressor, NsModel, NsOptions, StandIn, SuppressorSlot,
};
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

// ------------------------------------------------------------ warm starts

/// The models that start too quiet and need a warm-up (built only when
/// their weights are here).
fn settling_models() -> Vec<NsModel> {
    [NsModel::DpdfNet2, NsModel::DeepFilterNet3]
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

fn run_slot(slot: &mut SuppressorSlot, input: &[f32]) -> Vec<f32> {
    let mut out = Vec::with_capacity(input.len());
    for chunk in input.chunks_exact(FRAME_SIZE) {
        let mut f: Frame = chunk.try_into().unwrap();
        slot.process(&mut f);
        out.extend_from_slice(&f);
    }
    out
}

const WINDOW: usize = SAMPLE_RATE as usize / 10;

/// Level of `out` against `reference` (dB) in each 100 ms window of the
/// first `seconds` of input where the reference holds speech (within 15 dB
/// of its loudest window); both outputs `latency` samples late.
fn speech_level_vs(
    out: &[f32],
    reference: &[f32],
    latency: usize,
    seconds: f32,
) -> Vec<(usize, f32)> {
    let levels: Vec<f32> = reference[latency..]
        .chunks_exact(WINDOW)
        .map(power_db)
        .collect();
    let loud = levels.iter().copied().fold(f32::MIN, f32::max);
    let n = ((seconds * 10.0) as usize).min(levels.len());
    (0..n)
        .filter(|&k| levels[k] >= loud - 15.0)
        .map(|k| {
            let w = &out[latency + k * WINDOW..latency + (k + 1) * WINDOW];
            (k, power_db(w) - levels[k])
        })
        .collect()
}

fn bit_identical(a: &[f32], b: &[f32]) -> bool {
    a.len() == b.len() && a.iter().zip(b).all(|(x, y)| x.to_bits() == y.to_bits())
}

fn start_config(m: NsModel) -> EngineConfig {
    EngineConfig {
        echo_cancellation: false,
        auto_gain: false,
        limiter: None,
        noise_model: m,
        ..Default::default()
    }
}

/// A call starts with the speech at its steady level: the stand-in carries
/// it while the model warms up. (The synthetic speech here hardly shows the
/// models' quiet start, which real speech does: see the next test. This one
/// guards the stand-in's level wherever the tests run.)
#[test]
fn a_call_starts_at_the_steady_speech_level() {
    let input = noisy_speech(6.0, 31);
    for m in settling_models() {
        // Steady state: an engine that has heard the same audio before.
        let mut settled = VoiceEngine::new(start_config(m)).unwrap();
        let latency = settled.latency_samples();
        run_engine(&mut settled, &input);
        let steady = run_engine(&mut settled, &input);
        let start = run_engine(&mut VoiceEngine::new(start_config(m)).unwrap(), &input);
        let windows = speech_level_vs(&start, &steady, latency, 3.0);
        assert!(windows.len() >= 10, "{m}: {} speech windows", windows.len());
        for &(k, d) in &windows {
            assert!(
                (-2.0..=6.0).contains(&d),
                "{m}: speech {d:+.1} dB from its steady level at {} ms",
                k * 100
            );
        }
    }
}

/// The same on real noisy speech (`$FLUX_AUDIO_SPEECH_DIR`, e.g. the DNS5
/// headset clips; skipped without), where the model on its own loses the
/// first words: the first speech of every clip, and its first second, are
/// no quieter than their steady level. (They can be louder: the stand-in
/// lets more noise through, a crying baby, say, until the model takes over.)
#[test]
fn a_call_starts_at_the_steady_speech_level_on_real_speech() {
    let clips = support::speech_clips();
    if clips.is_empty() {
        return;
    }
    // Every sixth clip keeps the test short.
    let clips: Vec<_> = clips.into_iter().step_by(6).collect();
    for m in settling_models() {
        let mut alone_worst = 0.0f32;
        for (name, clip) in &clips {
            let first_3s = &clip[..(3.2 * SAMPLE_RATE as f32) as usize];
            let first_6s = &clip[..clip.len().min(6 * SAMPLE_RATE as usize)];
            let mut settled = VoiceEngine::new(start_config(m)).unwrap();
            let latency = settled.latency_samples();
            run_engine(&mut settled, first_6s);
            let steady = run_engine(&mut settled, first_3s);
            let start = run_engine(&mut VoiceEngine::new(start_config(m)).unwrap(), first_3s);
            let windows = speech_level_vs(&start, &steady, latency, 3.0);
            let Some(&(k, first)) = windows.first() else {
                continue;
            };
            assert!(
                first >= -2.0,
                "{m}, {name}: first speech (at {} ms) {first:+.1} dB from its steady level",
                k * 100
            );
            let second: Vec<f32> = windows.iter().filter(|w| w.0 < 10).map(|w| w.1).collect();
            if !second.is_empty() {
                let mean = 10.0
                    * (second.iter().map(|d| 10f32.powf(d / 10.0)).sum::<f32>()
                        / second.len() as f32)
                        .log10();
                assert!(
                    mean >= -2.0,
                    "{m}, {name}: first second's speech {mean:+.1} dB from its steady level"
                );
            }
            // What the stand-in covers: the model heard from the first frame.
            let mut alone = m.build(&opts()).unwrap();
            run_suppressor(alone.as_mut(), first_6s);
            let alone_steady = run_suppressor(alone.as_mut(), first_3s);
            let alone_start = run_suppressor(m.build(&opts()).unwrap().as_mut(), first_3s);
            let worst = speech_level_vs(&alone_start, &alone_steady, latency, 1.0)
                .iter()
                .map(|w| w.1)
                .fold(0.0, f32::min);
            alone_worst = alone_worst.min(worst);
        }
        assert!(
            alone_worst < -10.0,
            "{m} alone: worst start window {alone_worst:+.1} dB (the stand-in covers nothing)"
        );
    }
}

/// Once heard, a model that warmed up behind the stand-in sounds exactly as
/// it would have had it been heard from the first frame.
#[test]
fn a_warmed_up_model_is_heard_bit_identical() {
    let input = noisy_speech(5.0, 33);
    let cfg = CrossfadeConfig::default();
    for m in settling_models() {
        let reference = run_suppressor(m.build(&opts()).unwrap().as_mut(), &input);
        let ns = m.build(&opts()).unwrap();
        let settle = ns.settle_frames();
        assert!(settle > cfg.warmup_frames, "{m}: settles in {settle} frames");
        let stand_in = Box::new(StandIn::new(ns.as_ref()));
        assert_eq!(stand_in.latency_samples(), ns.latency_samples());
        let mut slot = SuppressorSlot::warming(ns, stand_in, cfg);
        // Reported as the model, and not as a switch.
        assert_eq!(slot.active_model(), m);
        assert!(!slot.is_switching());
        let out = run_slot(&mut slot, &input);
        let from = (settle + cfg.fade_frames) * FRAME_SIZE;
        assert!(bit_identical(&out[from..], &reference[from..]), "{m}");
        assert!(!bit_identical(&out[..from], &reference[..from]), "{m}");
    }
}

/// A model kept from one stream for the next starts the next exactly as a
/// newly built one would: nothing of the last stream carries over.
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
        let mut first = VoiceEngine::new(config()).unwrap();
        run_engine(&mut first, &earlier);
        let kept = first.into_suppressor();
        assert_eq!(kept.model(), m);
        let mut again = VoiceEngine::with_suppressor(config(), kept);
        let out = run_engine(&mut again, &input);
        let fresh = run_engine(&mut VoiceEngine::new(config()).unwrap(), &input);
        assert!(bit_identical(&out, &fresh), "{m}");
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

/// A model that cannot keep up goes at once: the stand-in fades in over
/// the crossfade, and the new model takes over from it once settled.
#[test]
fn a_model_too_slow_is_replaced_at_once() {
    let input = noisy_speech(5.0, 39);
    let at = 50;
    let cfg = CrossfadeConfig::default();
    for m in settling_models() {
        let mut slot = SuppressorSlot::new(Box::new(GainDelay::new(1.0, 0)), cfg);
        let mut settle = 0;
        let mut out = Vec::new();
        for (k, chunk) in input.chunks_exact(FRAME_SIZE).enumerate() {
            if k == at {
                let ns = m.build(&opts()).unwrap();
                settle = ns.settle_frames();
                let stand_in = Box::new(StandIn::new(ns.as_ref()));
                slot.replace(ns, stand_in);
            }
            let mut f: Frame = chunk.try_into().unwrap();
            slot.process(&mut f);
            out.extend_from_slice(&f);
            // Only the fade-out of the old model counts as a switch.
            let switching = (at..at + cfg.fade_frames - 1).contains(&k);
            assert_eq!(slot.is_switching(), switching, "{m}, frame {k}");
            if k >= at {
                assert_eq!(slot.active_model(), m);
            }
        }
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
    assert_eq!(flux_audio::engine::default_model(), NsModel::DpdfNet2);
    let missing = NsOptions {
        models_dir: Some("/nonexistent-flux-models".into()),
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
