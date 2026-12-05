//! WAV files and offline resampling for the voice examples.

use std::path::Path;

use flux_audio::frame::f32_to_i16;
use realfft::RealFftPlanner;

/// Reads a WAV file as mono 48 kHz (channels averaged, other rates
/// resampled). Integer PCM is scaled by `1 / 2^(bits - 1)`.
pub fn read_wav_48k(path: &Path) -> Result<Vec<f32>, String> {
    let err = |e: hound::Error| format!("{}: {e}", path.display());
    let mut reader = hound::WavReader::open(path).map_err(err)?;
    let spec = reader.spec();
    let interleaved: Vec<f32> = match spec.sample_format {
        hound::SampleFormat::Float => reader.samples::<f32>().collect::<Result<_, _>>(),
        hound::SampleFormat::Int => {
            let scale = 1.0 / (1u64 << (spec.bits_per_sample - 1)) as f32;
            reader
                .samples::<i32>()
                .map(|s| s.map(|v| v as f32 * scale))
                .collect::<Result<_, _>>()
        }
    }
    .map_err(err)?;
    let ch = spec.channels.max(1) as usize;
    let mono: Vec<f32> = interleaved
        .chunks_exact(ch)
        .map(|c| c.iter().sum::<f32>() / ch as f32)
        .collect();
    Ok(resample(&mono, spec.sample_rate, 48_000))
}

/// Writes mono 16-bit PCM, clamping to full scale.
pub fn write_wav_i16(path: &Path, samples: &[f32], sample_rate: u32) -> Result<(), String> {
    let err = |e: hound::Error| format!("{}: {e}", path.display());
    let spec = hound::WavSpec {
        channels: 1,
        sample_rate,
        bits_per_sample: 16,
        sample_format: hound::SampleFormat::Int,
    };
    let mut w = hound::WavWriter::create(path, spec).map_err(err)?;
    for &s in samples {
        w.write_sample(f32_to_i16(s)).map_err(err)?;
    }
    w.finalize().map_err(err)
}

/// Band-limited resampling of a whole signal in the frequency domain. It is
/// zero phase, so delays measured on the result are the signal's own.
pub fn resample(x: &[f32], from: u32, to: u32) -> Vec<f32> {
    if from == to || x.is_empty() {
        return x.to_vec();
    }
    let g = gcd(from as usize, to as usize);
    let (a, b) = (from as usize / g, to as usize / g);
    // Pad (with silence) to a multiple of `a` with small prime factors, so
    // the output length is exact and both transforms stay fast.
    let k = x.len().div_ceil(a).next_power_of_two();
    let (n, m) = (a * k, b * k);
    let mut planner = RealFftPlanner::<f32>::new();
    let fwd = planner.plan_fft_forward(n);
    let inv = planner.plan_fft_inverse(m);
    let mut input = fwd.make_input_vec();
    input[..x.len()].copy_from_slice(x);
    let mut spectrum = fwd.make_output_vec();
    fwd.process(&mut input, &mut spectrum).expect("fft");
    let mut out_spectrum = inv.make_input_vec();
    // Keep the bins both rates can represent; the Nyquist bin stays empty.
    let keep = n.min(m) / 2;
    out_spectrum[..keep].copy_from_slice(&spectrum[..keep]);
    out_spectrum[0].im = 0.0;
    let mut out = inv.make_output_vec();
    inv.process(&mut out_spectrum, &mut out).expect("inverse fft");
    let len = (x.len() as u64 * to as u64).div_ceil(from as u64) as usize;
    out.truncate(len);
    let scale = 1.0 / n as f32;
    out.iter_mut().for_each(|v| *v *= scale);
    out
}

fn gcd(mut a: usize, mut b: usize) -> usize {
    while b != 0 {
        (a, b) = (b, a % b);
    }
    a
}
