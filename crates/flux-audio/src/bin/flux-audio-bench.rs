//! flux-audio-bench: offline evaluation of the noise suppression models.
//!
//! Runs WAV files through one or all models frame by frame exactly as the
//! engine does (10 ms, 48 kHz), writes the processed audio for listening,
//! times every frame, verifies latency, and scores with DNSMOS when the
//! ONNX models are available. Run `flux-audio-bench help` for usage.

use std::fmt::Write as _;
use std::path::{Path, PathBuf};
use std::time::Instant;

use flux_audio::analysis::{estimate_delay, estimate_latency, percentile};
use flux_audio::engine::{EngineConfig, VoiceEngine};
use flux_audio::frame::{f32_to_i16, i16_to_f32, Frame, FRAME_SIZE, SAMPLE_RATE};
use flux_audio::ns::{NoiseSuppressor, NsModel, NsOptions, Weights};
use flux_audio::{synth, wav};

#[cfg(feature = "dnsmos")]
use flux_audio::dnsmos::{Dnsmos, DnsmosScore};

#[cfg(not(feature = "dnsmos"))]
#[derive(Clone, Copy, Debug, Default)]
struct DnsmosScore {
    sig: f64,
    bak: f64,
    ovrl: f64,
    p808: Option<f64>,
}

const USAGE: &str = "\
flux-audio-bench: evaluate flux-audio noise suppression models offline

USAGE:
  flux-audio-bench run     -i <wav|dir>... [-m <model|all>]... [-o <dir>] [--dnsmos <dir>]
                           [--models-dir <dir>] [--chain ns|engine] [--agc-first] [--atten-lim <dB>]
                           [--group-field <n>] [--personalized] [--no-compensate]
                           [--json <file>] [--threads <n>]
  flux-audio-bench models  [--models-dir <dir>]
  flux-audio-bench latency [-m <model|all>]... [--models-dir <dir>]
  flux-audio-bench dnsmos  --dnsmos <dir> [--personalized] [--threads <n>] <wav|dir>...
  flux-audio-bench mix     --speech <wav> -o <wav> [--noise pink|white|hum|clicks|mixed]
                           [--snr <dB>] [--seed <n>]

run:
  Processes every input with every selected model (default: all available),
  10 ms frame by frame on one thread, timing each frame. Writes
  <out>/<model>/<name>.wav (16-bit, latency removed unless --no-compensate)
  and reports per model: latency (reported and measured), mean/p99/max
  milliseconds per 10 ms frame, real-time factor, and with --dnsmos the mean
  DNSMOS SIG/BAK/OVRL (and P.808) over all files and per group, where the
  group is the n-th underscore-separated field of the file name
  (--group-field 3 gives the noise type for DNS Challenge clips).
  --chain engine runs the whole capture chain (HPF, model, AGC2, limiter)
  instead of the model alone; --agc-first puts AGC2 before the model.
  Each output also gets its noise floor and speech level: the 10th and
  90th percentile of its 10 ms frame levels (dBFS). The floor is the noise
  left between words.

Models: off webrtc rnnoise deepfilternet3 dpdfnet2 dpdfnet8 fastenhancer
DPDFNet weights are looked up in <models-dir>/dpdfnet (or $FLUX_AUDIO_MODELS_DIR).
";

#[derive(Default)]
struct Args {
    cmd: String,
    inputs: Vec<PathBuf>,
    models: Vec<String>,
    out: Option<PathBuf>,
    dnsmos: Option<PathBuf>,
    models_dir: Option<PathBuf>,
    chain_engine: bool,
    agc_first: bool,
    atten_lim: Option<f32>,
    group_field: Option<usize>,
    personalized: bool,
    compensate: bool,
    json: Option<PathBuf>,
    threads: usize,
    speech: Option<PathBuf>,
    noise: String,
    snr: f32,
    seed: u64,
}

fn parse_args() -> Result<Args, String> {
    let mut it = std::env::args().skip(1);
    let mut a = Args {
        cmd: it.next().unwrap_or_else(|| "help".into()),
        compensate: true,
        threads: std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4)
            .min(8),
        noise: "mixed".into(),
        snr: 5.0,
        seed: 1,
        ..Default::default()
    };
    let value = |it: &mut dyn Iterator<Item = String>, flag: &str| -> Result<String, String> {
        it.next().ok_or_else(|| format!("{flag} needs a value"))
    };
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "-i" | "--input" => a.inputs.push(value(&mut it, &arg)?.into()),
            "-m" | "--model" => a.models.push(value(&mut it, &arg)?),
            "-o" | "--out" => a.out = Some(value(&mut it, &arg)?.into()),
            "--dnsmos" => a.dnsmos = Some(value(&mut it, &arg)?.into()),
            "--models-dir" => a.models_dir = Some(value(&mut it, &arg)?.into()),
            "--chain" => a.chain_engine = value(&mut it, &arg)? == "engine",
            "--agc-first" => a.agc_first = true,
            "--atten-lim" => {
                a.atten_lim = Some(value(&mut it, &arg)?.parse().map_err(|e| format!("{e}"))?)
            }
            "--group-field" => {
                a.group_field = Some(value(&mut it, &arg)?.parse().map_err(|e| format!("{e}"))?)
            }
            "--personalized" => a.personalized = true,
            "--no-compensate" => a.compensate = false,
            "--json" => a.json = Some(value(&mut it, &arg)?.into()),
            "--threads" => a.threads = value(&mut it, &arg)?.parse().map_err(|e| format!("{e}"))?,
            "--speech" => a.speech = Some(value(&mut it, &arg)?.into()),
            "--noise" => a.noise = value(&mut it, &arg)?,
            "--snr" => a.snr = value(&mut it, &arg)?.parse().map_err(|e| format!("{e}"))?,
            "--seed" => a.seed = value(&mut it, &arg)?.parse().map_err(|e| format!("{e}"))?,
            "-h" | "--help" => a.cmd = "help".into(),
            s if s.starts_with('-') => return Err(format!("unknown option {s}")),
            _ => a.inputs.push(arg.into()),
        }
    }
    a.threads = a.threads.max(1);
    Ok(a)
}

fn main() {
    let args = match parse_args() {
        Ok(a) => a,
        Err(e) => {
            eprintln!("error: {e}\n\n{USAGE}");
            std::process::exit(2);
        }
    };
    let result = match args.cmd.as_str() {
        "run" => cmd_run(&args),
        "models" => cmd_models(&args),
        "latency" => cmd_latency(&args),
        "dnsmos" => cmd_dnsmos(&args),
        "mix" => cmd_mix(&args),
        "help" | "-h" | "--help" => {
            print!("{USAGE}");
            Ok(())
        }
        other => Err(format!("unknown command '{other}'\n\n{USAGE}")),
    };
    if let Err(e) = result {
        eprintln!("error: {e}");
        std::process::exit(1);
    }
}

fn ns_options(args: &Args) -> NsOptions {
    NsOptions {
        models_dir: args.models_dir.clone(),
        attenuation_limit_db: args.atten_lim,
    }
}

fn selected_models(args: &Args, opts: &NsOptions) -> Result<Vec<NsModel>, String> {
    if args.models.is_empty() || args.models.iter().any(|m| m == "all") {
        return Ok(NsModel::ALL
            .into_iter()
            .filter(|m| m.is_available(opts))
            .collect());
    }
    args.models.iter().map(|m| m.parse::<NsModel>()).collect()
}

fn collect_wavs(inputs: &[PathBuf]) -> Result<Vec<PathBuf>, String> {
    let mut files = Vec::new();
    for p in inputs {
        if p.is_dir() {
            let mut v: Vec<PathBuf> = std::fs::read_dir(p)
                .map_err(|e| format!("{}: {e}", p.display()))?
                .filter_map(|e| e.ok().map(|e| e.path()))
                .filter(|p| p.extension().is_some_and(|x| x.eq_ignore_ascii_case("wav")))
                .collect();
            v.sort();
            files.extend(v);
        } else if p.is_file() {
            files.push(p.clone());
        } else {
            return Err(format!("{}: not found", p.display()));
        }
    }
    if files.is_empty() {
        return Err("no input WAV files".into());
    }
    Ok(files)
}

fn group_of(path: &Path, field: Option<usize>) -> String {
    let stem = path
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    match field {
        Some(n) if n >= 1 => stem.split('_').nth(n - 1).unwrap_or("?").to_string(),
        _ => "all".into(),
    }
}

/// A unit under test: one model alone, or the whole engine around it.
enum Unit {
    Model(Box<dyn NoiseSuppressor>),
    Engine(Box<VoiceEngine>),
}

impl Unit {
    fn build(
        model: NsModel,
        opts: &NsOptions,
        engine: bool,
        agc_first: bool,
    ) -> Result<Self, String> {
        if engine {
            let cfg = EngineConfig {
                echo_cancellation: false,
                agc_before_ns: agc_first,
                noise_model: model,
                ns_options: opts.clone(),
                ..Default::default()
            };
            Ok(Unit::Engine(Box::new(
                VoiceEngine::new(cfg).map_err(|e| e.to_string())?,
            )))
        } else {
            Ok(Unit::Model(model.build(opts).map_err(|e| e.to_string())?))
        }
    }

    fn latency(&self) -> usize {
        match self {
            Unit::Model(m) => m.latency_samples(),
            Unit::Engine(e) => e.latency_samples(),
        }
    }

    fn process(&mut self, frame: &mut Frame) {
        match self {
            Unit::Model(m) => {
                let _ftz = flux_audio::dsp::denormal::FlushDenormals::new();
                m.process_frame(frame)
            }
            Unit::Engine(e) => {
                e.process_capture(frame);
            }
        }
    }
}

/// Runs `input` through `unit`, returning the output (same length as the
/// input, latency removed if `compensate`) and per-frame times in ms.
fn run_unit(unit: &mut Unit, input: &[f32], compensate: bool) -> (Vec<f32>, Vec<f64>) {
    let latency = unit.latency();
    let total = input.len() + if compensate { latency } else { 0 };
    let n_frames = total.div_ceil(FRAME_SIZE);
    let mut out = Vec::with_capacity(n_frames * FRAME_SIZE);
    let mut times = Vec::with_capacity(n_frames);
    let mut frame = [0f32; FRAME_SIZE];
    for f in 0..n_frames {
        let start = f * FRAME_SIZE;
        for (i, s) in frame.iter_mut().enumerate() {
            *s = input.get(start + i).copied().unwrap_or(0.0);
        }
        let t0 = Instant::now();
        unit.process(&mut frame);
        times.push(t0.elapsed().as_secs_f64() * 1e3);
        out.extend_from_slice(&frame);
    }
    let skip = if compensate { latency } else { 0 };
    let out = out[skip..skip + input.len()].to_vec();
    (out, times)
}

struct LatencyProbe {
    reported: usize,
    /// xcorr-aligned group delay (phase slope, 300-6000 Hz) and coherence.
    group_delay: Option<(f64, f64)>,
    /// Cross-correlation peak lag and normalized correlation.
    xcorr: (usize, f32),
}

impl LatencyProbe {
    /// The cross-correlation peak when the output is a close match of the
    /// input (exact for models that apply multi-frame complex filters),
    /// otherwise the phase-slope refinement (unbiased when a suppressor
    /// reshapes the spectrum). Returns (samples, quality).
    fn best(&self) -> Option<(f64, f64)> {
        if self.xcorr.1 >= 0.75 {
            Some((self.xcorr.0 as f64, self.xcorr.1 as f64))
        } else {
            self.group_delay.filter(|g| g.1 > 0.3)
        }
    }
}

/// Measures latency with a synthetic speech probe (+ light pink noise).
fn measure_latency(
    model: NsModel,
    opts: &NsOptions,
    engine: bool,
    agc_first: bool,
) -> Result<LatencyProbe, String> {
    let mut unit = Unit::build(model, opts, engine, agc_first)?;
    let reported = unit.latency();
    let n = SAMPLE_RATE as usize * 8;
    let speech = synth::speech_like(n, 7);
    let noise = synth::pink_noise(n, 0.003, 8);
    let probe: Vec<f32> = speech.iter().zip(&noise).map(|(s, w)| s + w).collect();
    let (out, _) = run_unit(&mut unit, &probe, false);
    // Skip the first second (model warm-up) on both sides.
    let skip = SAMPLE_RATE as usize;
    let gd = estimate_latency(&probe[skip..], &out[skip..], 9600);
    let xc = estimate_delay(&probe[skip..], &out[skip..], 9600);
    Ok(LatencyProbe {
        reported,
        group_delay: gd,
        xcorr: (xc.lag, xc.correlation),
    })
}

struct FileResult {
    file: PathBuf,
    group: String,
    score: Option<DnsmosScore>,
    /// 10th and 90th percentile of the 10 ms frame levels, dBFS.
    floor_db: f64,
    speech_db: f64,
}

/// The noise floor (10th percentile of 10 ms frame levels) and speech
/// level (90th percentile), in dBFS.
fn levels(x: &[f64], rate: u32) -> (f64, f64) {
    let n = (rate as usize / 100).max(1);
    let db: Vec<f64> = x
        .chunks_exact(n)
        .map(|c| 10.0 * (c.iter().map(|v| v * v).sum::<f64>() / n as f64 + 1e-12).log10())
        .collect();
    if db.is_empty() {
        return (f64::NAN, f64::NAN);
    }
    (percentile(&db, 10.0), percentile(&db, 90.0))
}

#[derive(Default)]
struct Agg {
    n: usize,
    sig: f64,
    bak: f64,
    ovrl: f64,
    p808: f64,
    p808_n: usize,
}

impl Agg {
    fn add(&mut self, s: &DnsmosScore) {
        self.n += 1;
        self.sig += s.sig;
        self.bak += s.bak;
        self.ovrl += s.ovrl;
        if let Some(p) = s.p808 {
            self.p808 += p;
            self.p808_n += 1;
        }
    }
    fn mean(&self) -> (f64, f64, f64, Option<f64>) {
        let n = self.n.max(1) as f64;
        (
            self.sig / n,
            self.bak / n,
            self.ovrl / n,
            (self.p808_n > 0).then(|| self.p808 / self.p808_n as f64),
        )
    }
}

struct ModelResult {
    label: String,
    latency_reported: Option<usize>,
    latency_measured: Option<(f64, f64)>,
    times: Vec<f64>,
    files: Vec<FileResult>,
}

#[cfg(feature = "dnsmos")]
fn score_all(
    dnsmos: Option<&Dnsmos>,
    items: &[(PathBuf, Vec<f64>, u32)],
    threads: usize,
) -> Vec<Option<DnsmosScore>> {
    let Some(d) = dnsmos else {
        return vec![None; items.len()];
    };
    let mut results: Vec<Option<DnsmosScore>> = vec![None; items.len()];
    let chunk = items.len().div_ceil(threads.max(1)).max(1);
    std::thread::scope(|s| {
        for (items, res) in items.chunks(chunk).zip(results.chunks_mut(chunk)) {
            s.spawn(move || {
                for ((path, audio, sr), r) in items.iter().zip(res.iter_mut()) {
                    match d.score(audio, *sr) {
                        Ok(v) => *r = Some(v),
                        Err(e) => eprintln!("dnsmos {}: {e}", path.display()),
                    }
                }
            });
        }
    });
    results
}

#[cfg(not(feature = "dnsmos"))]
fn score_all(
    _d: Option<&()>,
    items: &[(PathBuf, Vec<f64>, u32)],
    _threads: usize,
) -> Vec<Option<DnsmosScore>> {
    vec![None; items.len()]
}

#[cfg(feature = "dnsmos")]
fn load_dnsmos(args: &Args) -> Result<Option<Dnsmos>, String> {
    match &args.dnsmos {
        Some(dir) => {
            let d = Dnsmos::load(dir, args.personalized)?;
            eprintln!(
                "DNSMOS loaded from {} ({}{})",
                dir.display(),
                if args.personalized {
                    "personalized"
                } else {
                    "non-personalized"
                },
                if d.has_p808() { ", with P.808" } else { "" }
            );
            Ok(Some(d))
        }
        None => Ok(None),
    }
}

#[cfg(not(feature = "dnsmos"))]
fn load_dnsmos(args: &Args) -> Result<Option<()>, String> {
    if args.dnsmos.is_some() {
        return Err("this build has no DNSMOS support (feature dnsmos)".into());
    }
    Ok(None)
}

fn cmd_run(args: &Args) -> Result<(), String> {
    let opts = ns_options(args);
    let models = selected_models(args, &opts)?;
    let files = collect_wavs(&args.inputs)?;
    let dnsmos = load_dnsmos(args)?;
    if let Some(out) = &args.out {
        std::fs::create_dir_all(out).map_err(|e| format!("{}: {e}", out.display()))?;
    }

    eprintln!("Loading {} file(s)...", files.len());
    let mut inputs: Vec<Vec<f32>> = Vec::new();
    let mut originals: Vec<(PathBuf, Vec<f64>, u32)> = Vec::new();
    for f in &files {
        let (x, sr) = wav::read_mono_f64(f).map_err(|e| format!("{}: {e}", f.display()))?;
        inputs.push(wav::read_mono_48k(f).map_err(|e| format!("{}: {e}", f.display()))?);
        originals.push((f.clone(), x, sr));
    }
    let total_audio_s: f64 = inputs
        .iter()
        .map(|x| x.len() as f64 / SAMPLE_RATE as f64)
        .sum();

    let mut results: Vec<ModelResult> = Vec::new();
    if dnsmos.is_some() {
        eprintln!("Scoring unprocessed inputs...");
        let scores = score_all(dnsmos.as_ref(), &originals, args.threads);
        results.push(ModelResult {
            label: "unprocessed".into(),
            latency_reported: None,
            latency_measured: None,
            times: Vec::new(),
            files: files
                .iter()
                .zip(scores)
                .zip(&originals)
                .map(|((f, score), (_, x, sr))| {
                    let (floor_db, speech_db) = levels(x, *sr);
                    FileResult {
                        file: f.clone(),
                        group: group_of(f, args.group_field),
                        score,
                        floor_db,
                        speech_db,
                    }
                })
                .collect(),
        });
    }

    for &model in &models {
        let label = if args.chain_engine && args.agc_first {
            format!("engine-agc-first+{}", model.id())
        } else if args.chain_engine {
            format!("engine+{}", model.id())
        } else {
            model.id().to_string()
        };
        eprintln!(
            "Running {label} on {} file(s) ({total_audio_s:.0} s of audio)...",
            files.len()
        );
        let probe = match measure_latency(model, &opts, args.chain_engine, args.agc_first) {
            Ok(v) => v,
            Err(e) => {
                eprintln!("  skipped: {e}");
                continue;
            }
        };
        let reported = probe.reported;
        let mut times = Vec::new();
        let mut outputs: Vec<(PathBuf, Vec<f64>, u32)> = Vec::new();
        for (f, input) in files.iter().zip(&inputs) {
            let mut unit = Unit::build(model, &opts, args.chain_engine, args.agc_first)?;
            let (out, t) = run_unit(&mut unit, input, args.compensate);
            times.extend(t);
            if let Some(dir) = &args.out {
                let d = dir.join(&label);
                std::fs::create_dir_all(&d).map_err(|e| format!("{}: {e}", d.display()))?;
                let p = d.join(f.file_name().unwrap_or_default());
                wav::write_mono_i16(&p, &out, SAMPLE_RATE)
                    .map_err(|e| format!("{}: {e}", p.display()))?;
            }
            // Score exactly what is written to disk (16-bit).
            let q: Vec<f64> = out
                .iter()
                .map(|&v| i16_to_f32(f32_to_i16(v)) as f64)
                .collect();
            outputs.push((f.clone(), q, SAMPLE_RATE));
        }
        let scores = score_all(dnsmos.as_ref(), &outputs, args.threads);
        results.push(ModelResult {
            label,
            latency_reported: Some(reported),
            latency_measured: probe.best(),
            times,
            files: files
                .iter()
                .zip(scores)
                .zip(&outputs)
                .map(|((f, score), (_, x, sr))| {
                    let (floor_db, speech_db) = levels(x, *sr);
                    FileResult {
                        file: f.clone(),
                        group: group_of(f, args.group_field),
                        score,
                        floor_db,
                        speech_db,
                    }
                })
                .collect(),
        });
    }

    print_report(&results, dnsmos.is_some(), args.group_field.is_some());
    if let Some(path) = &args.json {
        std::fs::write(path, to_json(&results)).map_err(|e| format!("{}: {e}", path.display()))?;
        eprintln!("Wrote {}", path.display());
    }
    if let Some(out) = &args.out {
        eprintln!("Processed audio in {}", out.display());
    }
    Ok(())
}

fn ms(samples: usize) -> f64 {
    samples as f64 * 1000.0 / SAMPLE_RATE as f64
}

fn print_report(results: &[ModelResult], with_dnsmos: bool, grouped: bool) {
    let mut s = String::new();
    let _ = writeln!(
        s,
        "\n{:<24} {:>9} {:>9} {:>8} {:>8} {:>8} {:>7} {:>7} {:>7} {:>7}{}",
        "model",
        "lat ms",
        "meas ms",
        "mean ms",
        "p99 ms",
        "max ms",
        "RTF",
        "RTFp99",
        "floor",
        "speech",
        if with_dnsmos {
            "    SIG    BAK   OVRL   P808"
        } else {
            ""
        }
    );
    for r in results {
        let lat = r
            .latency_reported
            .map(|l| format!("{:.2}", ms(l)))
            .unwrap_or_else(|| "-".into());
        let meas = r
            .latency_measured
            .map(|(l, c)| {
                if c > 0.2 {
                    format!("{:.2}", l * 1000.0 / SAMPLE_RATE as f64)
                } else {
                    "n/a".into()
                }
            })
            .unwrap_or_else(|| "-".into());
        let (mean, p99, max) = if r.times.is_empty() {
            ("-".into(), "-".into(), "-".into())
        } else {
            let mean = r.times.iter().sum::<f64>() / r.times.len() as f64;
            let p99 = percentile(&r.times, 99.0);
            let max = r.times.iter().cloned().fold(0.0, f64::max);
            (
                format!("{mean:.3}"),
                format!("{p99:.3}"),
                format!("{max:.2}"),
            )
        };
        let (rtf, rtf99) = if r.times.is_empty() {
            ("-".into(), "-".into())
        } else {
            let mean = r.times.iter().sum::<f64>() / r.times.len() as f64;
            (
                format!("{:.3}", mean / 10.0),
                format!("{:.3}", percentile(&r.times, 99.0) / 10.0),
            )
        };
        let mean_of = |f: fn(&FileResult) -> f64| {
            let v: Vec<f64> = r.files.iter().map(f).filter(|v| v.is_finite()).collect();
            v.iter().sum::<f64>() / v.len().max(1) as f64
        };
        let floor = mean_of(|f| f.floor_db);
        let speech = mean_of(|f| f.speech_db);
        let _ = write!(
            s,
            "{:<24} {lat:>9} {meas:>9} {mean:>8} {p99:>8} {max:>8} {rtf:>7} {rtf99:>7} {floor:>7.1} {speech:>7.1}",
            r.label
        );
        if with_dnsmos {
            let mut agg = Agg::default();
            r.files
                .iter()
                .filter_map(|f| f.score.as_ref())
                .for_each(|sc| agg.add(sc));
            let (sig, bak, ovrl, p808) = agg.mean();
            let _ = write!(
                s,
                " {sig:>6.3} {bak:>6.3} {ovrl:>6.3} {}",
                p808.map(|v| format!("{v:>6.3}"))
                    .unwrap_or_else(|| "     -".into())
            );
        }
        s.push('\n');
    }
    if with_dnsmos && grouped {
        let groups: Vec<String> = {
            let mut g: Vec<String> = results
                .first()
                .map(|r| r.files.iter().map(|f| f.group.clone()).collect())
                .unwrap_or_default();
            g.sort();
            g.dedup();
            g
        };
        for (title, pick) in [("OVRL", 2usize), ("SIG", 0), ("BAK", 1)] {
            let _ = write!(s, "\nDNSMOS {title} by group\n{:<14}", "group");
            for r in results {
                let _ = write!(s, " {:>14}", truncate(&r.label, 14));
            }
            s.push('\n');
            for g in &groups {
                let _ = write!(s, "{:<14}", g);
                for r in results {
                    let mut agg = Agg::default();
                    r.files
                        .iter()
                        .filter(|f| &f.group == g)
                        .filter_map(|f| f.score.as_ref())
                        .for_each(|sc| agg.add(sc));
                    let (sig, bak, ovrl, _) = agg.mean();
                    let v = [sig, bak, ovrl][pick];
                    let _ = write!(s, " {:>14.3}", v);
                }
                s.push('\n');
            }
        }
    }
    print!("{s}");
}

fn truncate(s: &str, n: usize) -> &str {
    if s.len() <= n {
        s
    } else {
        &s[..n]
    }
}

fn json_str(s: &str) -> String {
    let mut o = String::from("\"");
    for c in s.chars() {
        match c {
            '"' => o.push_str("\\\""),
            '\\' => o.push_str("\\\\"),
            c if (c as u32) < 0x20 => {
                let _ = write!(o, "\\u{:04x}", c as u32);
            }
            c => o.push(c),
        }
    }
    o.push('"');
    o
}

fn json_num(v: f64) -> String {
    if v.is_finite() {
        format!("{v}")
    } else {
        "null".into()
    }
}

fn to_json(results: &[ModelResult]) -> String {
    let mut s = String::from("{\"results\":[");
    for (i, r) in results.iter().enumerate() {
        if i > 0 {
            s.push(',');
        }
        let mean = if r.times.is_empty() {
            f64::NAN
        } else {
            r.times.iter().sum::<f64>() / r.times.len() as f64
        };
        let _ = write!(
            s,
            "{{\"model\":{},\"latency_reported_samples\":{},\"latency_measured_samples\":{},\"frames\":{},\"mean_ms\":{},\"p99_ms\":{},\"max_ms\":{},\"files\":[",
            json_str(&r.label),
            r.latency_reported.map(|v| v.to_string()).unwrap_or_else(|| "null".into()),
            r.latency_measured.map(|v| format!("{:.1}", v.0)).unwrap_or_else(|| "null".into()),
            r.times.len(),
            json_num(mean),
            json_num(if r.times.is_empty() { f64::NAN } else { percentile(&r.times, 99.0) }),
            json_num(r.times.iter().cloned().fold(f64::NAN, f64::max)),
        );
        for (j, f) in r.files.iter().enumerate() {
            if j > 0 {
                s.push(',');
            }
            let _ = write!(
                s,
                "{{\"file\":{},\"group\":{},\"floor_db\":{},\"speech_db\":{}",
                json_str(&f.file.display().to_string()),
                json_str(&f.group),
                json_num(f.floor_db),
                json_num(f.speech_db)
            );
            if let Some(sc) = &f.score {
                let _ = write!(
                    s,
                    ",\"sig\":{},\"bak\":{},\"ovrl\":{},\"p808\":{}",
                    json_num(sc.sig),
                    json_num(sc.bak),
                    json_num(sc.ovrl),
                    sc.p808.map(json_num).unwrap_or_else(|| "null".into())
                );
            }
            s.push('}');
        }
        s.push_str("]}");
    }
    s.push_str("]}\n");
    s
}

fn cmd_models(args: &Args) -> Result<(), String> {
    let opts = ns_options(args);
    println!(
        "{:<16} {:<10} {:>8} {:>6} {:>8}  {:<44} {:<44} weights",
        "id", "available", "rate", "hop", "lat ms", "code license", "weights license"
    );
    for m in NsModel::ALL {
        let i = m.info();
        let weights = match i.weights {
            Weights::None => "none".to_string(),
            Weights::Embedded { bytes, origin } => {
                format!("embedded, {} KB ({origin})", bytes / 1000)
            }
            Weights::File {
                file,
                bytes,
                origin,
                ..
            } => format!(
                "file {} ({} KB, {origin}){}",
                m.weights_path(&opts)
                    .map(|p| p.display().to_string())
                    .unwrap_or_else(|| file.to_string()),
                bytes / 1000,
                if m.is_available(&opts) {
                    ""
                } else {
                    " MISSING"
                }
            ),
        };
        println!(
            "{:<16} {:<10} {:>8} {:>6} {:>8.2}  {:<44} {:<44} {}",
            i.id,
            if m.is_available(&opts) {
                "yes"
            } else if m.compiled_in() {
                "no weights"
            } else {
                "not built"
            },
            i.native_sample_rate,
            i.native_hop,
            ms(i.latency_samples),
            i.code_license,
            i.weights_license,
            weights
        );
    }
    Ok(())
}

fn cmd_latency(args: &Args) -> Result<(), String> {
    let opts = ns_options(args);
    let models = selected_models(args, &opts)?;
    println!(
        "{:<16} {:>9} {:>9} {:>11} {:>9} {:>12} {:>9}",
        "model", "reported", "measured", "xcorr peak", "xcorr r", "phase slope", "coherence"
    );
    for m in models {
        match measure_latency(m, &opts, args.chain_engine, args.agc_first) {
            Ok(p) => {
                let (gd, coh) = p.group_delay.unwrap_or((f64::NAN, f64::NAN));
                let best = p
                    .best()
                    .map(|b| format!("{:.1}", b.0))
                    .unwrap_or_else(|| "n/a".into());
                println!(
                    "{:<16} {:>9} {:>9} {:>11} {:>9.3} {:>12.1} {:>9.3}",
                    m.id(),
                    p.reported,
                    best,
                    p.xcorr.0,
                    p.xcorr.1,
                    gd,
                    coh
                );
            }
            Err(e) => println!("{:<16} error: {e}", m.id()),
        }
    }
    println!(
        "(samples at 48 kHz; measured = cross-correlation peak when r >= 0.75, else the xcorr-aligned phase slope over 300-6000 Hz)"
    );
    if let Some(tier) = flux_audio::ns::fastenhancer_tier() {
        println!("fastenhancer int8 tier: {tier}");
    }
    Ok(())
}

fn cmd_dnsmos(args: &Args) -> Result<(), String> {
    let dnsmos = load_dnsmos(args)?;
    if dnsmos.is_none() {
        return Err("--dnsmos <dir> is required".into());
    }
    let files = collect_wavs(&args.inputs)?;
    let mut items = Vec::new();
    for f in &files {
        let (x, sr) = wav::read_mono_f64(f).map_err(|e| format!("{}: {e}", f.display()))?;
        items.push((f.clone(), x, sr));
    }
    let scores = score_all(dnsmos.as_ref(), &items, args.threads);
    println!(
        "{:<60} {:>7} {:>7} {:>7} {:>7}",
        "file", "SIG", "BAK", "OVRL", "P808"
    );
    let mut agg = Agg::default();
    for (f, s) in files.iter().zip(scores) {
        if let Some(s) = s {
            agg.add(&s);
            println!(
                "{:<60} {:>7.4} {:>7.4} {:>7.4} {:>7}",
                f.file_name().unwrap_or_default().to_string_lossy(),
                s.sig,
                s.bak,
                s.ovrl,
                s.p808
                    .map(|v| format!("{v:.4}"))
                    .unwrap_or_else(|| "-".into())
            );
        }
    }
    let (sig, bak, ovrl, p808) = agg.mean();
    println!(
        "{:<60} {sig:>7.4} {bak:>7.4} {ovrl:>7.4} {:>7}",
        "MEAN",
        p808.map(|v| format!("{v:.4}"))
            .unwrap_or_else(|| "-".into())
    );
    Ok(())
}

fn cmd_mix(args: &Args) -> Result<(), String> {
    let speech_path = args.speech.as_ref().ok_or("--speech <wav> is required")?;
    let out = args.out.as_ref().ok_or("-o <wav> is required")?;
    let speech =
        wav::read_mono_48k(speech_path).map_err(|e| format!("{}: {e}", speech_path.display()))?;
    let n = speech.len();
    let seed = args.seed;
    let noise: Vec<f32> = match args.noise.as_str() {
        "pink" => synth::pink_noise(n, 0.1, seed),
        "white" => synth::white_noise(n, 0.1, seed),
        "hum" => synth::hum(n, 60.0, 0.1),
        "clicks" => synth::clicks(n, 6.0, 0.5, seed),
        "mixed" => {
            let p = synth::pink_noise(n, 0.1, seed);
            let h = synth::hum(n, 60.0, 0.05);
            let c = synth::clicks(n, 5.0, 0.4, seed + 1);
            (0..n).map(|i| p[i] + h[i] + c[i]).collect()
        }
        other => return Err(format!("unknown noise '{other}'")),
    };
    let mut mixed = synth::mix_at_snr(&speech, &noise, args.snr);
    let peak = mixed.iter().fold(0f32, |m, v| m.max(v.abs()));
    if peak > 0.99 {
        mixed.iter_mut().for_each(|v| *v *= 0.99 / peak);
    }
    wav::write_mono_i16(out, &mixed, SAMPLE_RATE).map_err(|e| format!("{}: {e}", out.display()))?;
    eprintln!(
        "Wrote {} ({:.1} s, SNR {} dB)",
        out.display(),
        n as f32 / SAMPLE_RATE as f32,
        args.snr
    );
    Ok(())
}
