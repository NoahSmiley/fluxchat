//! DNSMOS: Microsoft's non-intrusive speech quality metric from the Deep
//! Noise Suppression challenge (P.835 SIG/BAK/OVRL and P.808 MOS), run with
//! tract.
//!
//! This reproduces `dnsmos_local.py` as it runs with librosa 0.9.x:
//! * input resampled to 16 kHz with resampy `kaiser_best`
//!   ([`crate::dsp::resample::resample_resampy`]);
//! * clips shorter than 9.01 s are repeated, then scored in 9.01 s windows
//!   with a 1 s hop and averaged;
//! * P.835 raw outputs are mapped through the published polynomials
//!   (non-personalized or personalized);
//! * P.808 takes a librosa `melspectrogram` (n_fft 321, hop 160, 120 Slaney
//!   mels, zero-padded centered frames), `power_to_db(ref=max)`, then
//!   `(x + 40) / 40`.
//!
//! The ONNX files are not bundled; point [`Dnsmos::load`] at a directory
//! containing `sig_bak_ovr.onnx` and optionally `model_v8.onnx`.

use std::path::Path;
use std::sync::Arc;

use realfft::{RealFftPlanner, RealToComplex};
use tract_onnx::prelude::*;

use crate::dsp::resample::{resample_resampy, ResampyFilter};

pub const SAMPLING_RATE: u32 = 16_000;
pub const INPUT_LENGTH: f64 = 9.01;

type Plan = TypedSimplePlan<TypedModel>;

#[derive(Clone, Copy, Debug, Default)]
pub struct DnsmosScore {
    pub sig: f64,
    pub bak: f64,
    pub ovrl: f64,
    pub sig_raw: f64,
    pub bak_raw: f64,
    pub ovrl_raw: f64,
    pub p808: Option<f64>,
    pub num_hops: usize,
}

pub struct Dnsmos {
    p835: Plan,
    p808: Option<Plan>,
    mel: MelSpec,
    personalized: bool,
}

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

fn load_plan(path: &Path, shape: &[usize]) -> Result<Plan, String> {
    tract_onnx::onnx()
        .model_for_path(path)
        .map_err(err)?
        .with_input_fact(0, f32::fact(shape).into())
        .map_err(err)?
        .into_optimized()
        .map_err(err)?
        .into_runnable()
        .map_err(err)
}

fn poly(coeffs: &[f64], x: f64) -> f64 {
    // np.poly1d: highest power first.
    coeffs.iter().fold(0.0, |acc, &c| acc * x + c)
}

impl Dnsmos {
    /// Loads `sig_bak_ovr.onnx` (required) and `model_v8.onnx` (optional)
    /// from `dir`. `personalized` selects the pDNSMOS polynomial; use it
    /// only with the personalized `sig_bak_ovr.onnx`.
    pub fn load(dir: &Path, personalized: bool) -> Result<Self, String> {
        let len = (INPUT_LENGTH * SAMPLING_RATE as f64) as usize;
        let p835_path = dir.join("sig_bak_ovr.onnx");
        let p835 = load_plan(&p835_path, &[1, len])
            .map_err(|e| format!("{}: {e}", p835_path.display()))?;
        let p808_path = dir.join("model_v8.onnx");
        let p808 = if p808_path.is_file() {
            Some(
                load_plan(&p808_path, &[1, 900, 120])
                    .map_err(|e| format!("{}: {e}", p808_path.display()))?,
            )
        } else {
            None
        };
        Ok(Self {
            p835,
            p808,
            mel: MelSpec::new(),
            personalized,
        })
    }

    pub fn has_p808(&self) -> bool {
        self.p808.is_some()
    }

    fn calibrate(&self, sig: f64, bak: f64, ovr: f64) -> (f64, f64, f64) {
        if self.personalized {
            (
                poly(&[-0.01019296, 0.02751166, 1.19576786, -0.24348726], sig),
                poly(&[-0.04976499, 0.44276479, -0.1644611, 0.96883132], bak),
                poly(&[-0.00533021, 0.005101, 1.18058466, -0.11236046], ovr),
            )
        } else {
            (
                poly(&[-0.08397278, 1.22083953, 0.0052439], sig),
                poly(&[-0.13166888, 1.60915514, -0.39604546], bak),
                poly(&[-0.06766283, 1.11546468, 0.04602535], ovr),
            )
        }
    }

    /// Scores mono audio given as `f64` in `[-1, 1]` at `sample_rate`
    /// (what `soundfile.read` returns for the same file).
    pub fn score(&self, audio: &[f64], sample_rate: u32) -> Result<DnsmosScore, String> {
        if audio.is_empty() {
            return Err("empty audio".into());
        }
        let fs = SAMPLING_RATE as f64;
        let mut a = if sample_rate == SAMPLING_RATE {
            audio.to_vec()
        } else {
            resample_resampy(audio, sample_rate, SAMPLING_RATE, ResampyFilter::KaiserBest)
        };
        let len_samples = (INPUT_LENGTH * fs) as usize;
        while a.len() < len_samples {
            a.extend_from_within(..);
        }
        let num_hops = (((a.len() as f64 / fs).floor() - INPUT_LENGTH) as i64 + 1).max(0) as usize;

        let mut acc = DnsmosScore::default();
        let mut p808_sum = 0.0;
        let mut used = 0usize;
        for idx in 0..num_hops {
            let start = (idx as f64 * fs) as usize;
            let end = (((idx as f64) + INPUT_LENGTH) * fs) as usize;
            if end > a.len() || end - start < len_samples {
                continue;
            }
            let seg = &a[start..end];

            let input: Vec<f32> = seg.iter().map(|&v| v as f32).collect();
            let t = Tensor::from_shape(&[1, seg.len()], &input).map_err(err)?;
            let out = self.p835.run(tvec!(t.into_tvalue())).map_err(err)?;
            let v = out[0].as_slice::<f32>().map_err(err)?;
            let (sig_raw, bak_raw, ovr_raw) = (v[0] as f64, v[1] as f64, v[2] as f64);
            let (sig, bak, ovr) = self.calibrate(sig_raw, bak_raw, ovr_raw);
            acc.sig_raw += sig_raw;
            acc.bak_raw += bak_raw;
            acc.ovrl_raw += ovr_raw;
            acc.sig += sig;
            acc.bak += bak;
            acc.ovrl += ovr;

            if let Some(p808) = &self.p808 {
                let mel = self.mel.compute(&seg[..seg.len() - 160]);
                let frames = mel.len() / 120;
                let t = Tensor::from_shape(&[1, frames, 120], &mel).map_err(err)?;
                let out = p808.run(tvec!(t.into_tvalue())).map_err(err)?;
                p808_sum += out[0].as_slice::<f32>().map_err(err)?[0] as f64;
            }
            used += 1;
        }
        if used == 0 {
            return Err("audio too short for a 9.01 s DNSMOS window".into());
        }
        let n = used as f64;
        Ok(DnsmosScore {
            sig: acc.sig / n,
            bak: acc.bak / n,
            ovrl: acc.ovrl / n,
            sig_raw: acc.sig_raw / n,
            bak_raw: acc.bak_raw / n,
            ovrl_raw: acc.ovrl_raw / n,
            p808: self.p808.as_ref().map(|_| p808_sum / n),
            num_hops,
        })
    }
}

/// librosa 0.9 `melspectrogram` + `power_to_db(ref=np.max)` as used by
/// `dnsmos_local.audio_melspec`.
struct MelSpec {
    n_fft: usize,
    hop: usize,
    window: Vec<f64>,
    /// [n_mels][n_fft / 2 + 1], float32-rounded like librosa's default dtype.
    weights: Vec<Vec<f64>>,
    fft: Arc<dyn RealToComplex<f64>>,
}

fn hz_to_mel(f: f64) -> f64 {
    let f_sp = 200.0 / 3.0;
    let min_log_hz = 1000.0;
    let min_log_mel = min_log_hz / f_sp;
    let logstep = 6.4f64.ln() / 27.0;
    if f >= min_log_hz {
        min_log_mel + (f / min_log_hz).ln() / logstep
    } else {
        f / f_sp
    }
}

fn mel_to_hz(m: f64) -> f64 {
    let f_sp = 200.0 / 3.0;
    let min_log_hz = 1000.0;
    let min_log_mel = min_log_hz / f_sp;
    let logstep = 6.4f64.ln() / 27.0;
    if m >= min_log_mel {
        min_log_hz * (logstep * (m - min_log_mel)).exp()
    } else {
        f_sp * m
    }
}

impl MelSpec {
    fn new() -> Self {
        let (sr, n_fft, hop, n_mels) = (16_000.0f64, 321usize, 160usize, 120usize);
        // scipy.signal.get_window('hann', n_fft, fftbins=True): periodic Hann.
        let window: Vec<f64> = (0..n_fft)
            .map(|n| 0.5 - 0.5 * (2.0 * std::f64::consts::PI * n as f64 / n_fft as f64).cos())
            .collect();
        let n_bins = n_fft / 2 + 1;
        // np.fft.rfftfreq(n, d=1/sr): k * (1 / (n * d))
        let val = 1.0 / (n_fft as f64 * (1.0 / sr));
        let fftfreqs: Vec<f64> = (0..n_bins).map(|k| k as f64 * val).collect();
        // np.linspace(min_mel, max_mel, n_mels + 2): i * step + start, last = stop
        let (min_mel, max_mel) = (hz_to_mel(0.0), hz_to_mel(sr / 2.0));
        let step = (max_mel - min_mel) / (n_mels + 1) as f64;
        let mel_f: Vec<f64> = (0..n_mels + 2)
            .map(|i| {
                mel_to_hz(if i == n_mels + 1 {
                    max_mel
                } else {
                    i as f64 * step + min_mel
                })
            })
            .collect();
        let weights = (0..n_mels)
            .map(|i| {
                let fdiff_lo = mel_f[i + 1] - mel_f[i];
                let fdiff_hi = mel_f[i + 2] - mel_f[i + 1];
                let enorm = 2.0 / (mel_f[i + 2] - mel_f[i]);
                fftfreqs
                    .iter()
                    .map(|&f| {
                        let lower = -(mel_f[i] - f) / fdiff_lo;
                        let upper = (mel_f[i + 2] - f) / fdiff_hi;
                        let w = (lower.min(upper)).max(0.0) as f32;
                        ((w as f64) * enorm) as f32 as f64
                    })
                    .collect()
            })
            .collect();
        let fft = RealFftPlanner::<f64>::new().plan_fft_forward(n_fft);
        Self {
            n_fft,
            hop,
            window,
            weights,
            fft,
        }
    }

    /// Returns `[frames][n_mels]` row-major, as float32 (model input).
    fn compute(&self, y: &[f64]) -> Vec<f32> {
        let pad = self.n_fft / 2;
        let mut padded = vec![0.0f64; y.len() + 2 * pad];
        padded[pad..pad + y.len()].copy_from_slice(y);
        let frames = 1 + (padded.len() - self.n_fft) / self.hop;
        let n_mels = self.weights.len();
        let mut mel = vec![0.0f64; frames * n_mels];
        let mut buf = self.fft.make_input_vec();
        let mut spec = self.fft.make_output_vec();
        let mut power = vec![0.0f64; spec.len()];
        for t in 0..frames {
            let s = &padded[t * self.hop..t * self.hop + self.n_fft];
            for ((b, &x), &w) in buf.iter_mut().zip(s).zip(&self.window) {
                *b = x * w;
            }
            self.fft.process(&mut buf, &mut spec).expect("fft");
            for (p, c) in power.iter_mut().zip(&spec) {
                *p = c.norm_sqr();
            }
            for (m, w) in self.weights.iter().enumerate() {
                mel[t * n_mels + m] = w.iter().zip(&power).map(|(a, b)| a * b).sum();
            }
        }
        let amin = 1e-10f64;
        let ref_value = mel.iter().cloned().fold(f64::MIN, f64::max);
        let ref_db = 10.0 * ref_value.max(amin).log10();
        let mut db: Vec<f64> = mel
            .iter()
            .map(|&v| 10.0 * v.max(amin).log10() - ref_db)
            .collect();
        let top = db.iter().cloned().fold(f64::MIN, f64::max) - 80.0;
        for v in db.iter_mut() {
            *v = v.max(top);
        }
        db.into_iter().map(|v| ((v + 40.0) / 40.0) as f32).collect()
    }
}
