//! WAV file helpers for the bench tool and tests.
//!
//! Integer PCM is scaled by `1 / 2^(bits - 1)` like `soundfile.read`, so
//! numbers computed here (DNSMOS in particular) see the same samples as the
//! Python reference tools.

use std::path::Path;

use crate::dsp::resample::{resample_resampy, ResampyFilter};
use crate::frame::SAMPLE_RATE;

/// Reads a WAV file as mono `f64` (channels averaged) and its sample rate.
pub fn read_mono_f64(path: &Path) -> Result<(Vec<f64>, u32), hound::Error> {
    let mut reader = hound::WavReader::open(path)?;
    let spec = reader.spec();
    let ch = spec.channels.max(1) as usize;
    let interleaved: Vec<f64> = match spec.sample_format {
        hound::SampleFormat::Float => reader
            .samples::<f32>()
            .map(|s| s.map(|v| v as f64))
            .collect::<Result<_, _>>()?,
        hound::SampleFormat::Int => {
            let scale = 1.0 / (1u64 << (spec.bits_per_sample - 1)) as f64;
            reader
                .samples::<i32>()
                .map(|s| s.map(|v| v as f64 * scale))
                .collect::<Result<_, _>>()?
        }
    };
    let mono = if ch == 1 {
        interleaved
    } else {
        interleaved
            .chunks_exact(ch)
            .map(|c| c.iter().sum::<f64>() / ch as f64)
            .collect()
    };
    Ok((mono, spec.sample_rate))
}

/// Reads a WAV file as mono `f32` at 48 kHz, resampling (resampy
/// `kaiser_best`) when the file uses another rate.
pub fn read_mono_48k(path: &Path) -> Result<Vec<f32>, hound::Error> {
    let (x, sr) = read_mono_f64(path)?;
    let x = if sr == SAMPLE_RATE {
        x
    } else {
        resample_resampy(&x, sr, SAMPLE_RATE, ResampyFilter::KaiserBest)
    };
    Ok(x.into_iter().map(|v| v as f32).collect())
}

/// Writes mono 16-bit PCM, clamping to full scale.
pub fn write_mono_i16(path: &Path, samples: &[f32], sample_rate: u32) -> Result<(), hound::Error> {
    let spec = hound::WavSpec {
        channels: 1,
        sample_rate,
        bits_per_sample: 16,
        sample_format: hound::SampleFormat::Int,
    };
    let mut w = hound::WavWriter::create(path, spec)?;
    for &s in samples {
        w.write_sample(crate::frame::f32_to_i16(s))?;
    }
    w.finalize()
}

/// Writes mono 32-bit float.
pub fn write_mono_f32(path: &Path, samples: &[f32], sample_rate: u32) -> Result<(), hound::Error> {
    let spec = hound::WavSpec {
        channels: 1,
        sample_rate,
        bits_per_sample: 32,
        sample_format: hound::SampleFormat::Float,
    };
    let mut w = hound::WavWriter::create(path, spec)?;
    for &s in samples {
        w.write_sample(s)?;
    }
    w.finalize()
}
