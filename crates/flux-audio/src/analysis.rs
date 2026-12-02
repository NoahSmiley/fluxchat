//! Measurement helpers shared by the bench tool and the tests: latency by
//! cross-correlation, levels, echo return loss enhancement.

use realfft::RealFftPlanner;

/// Mean power in dBFS (full-scale sine = -3 dBFS); `-inf`-safe floor of -150.
pub fn power_db(x: &[f32]) -> f32 {
    if x.is_empty() {
        return -150.0;
    }
    let p = x.iter().map(|&v| (v as f64) * (v as f64)).sum::<f64>() / x.len() as f64;
    (10.0 * p.max(1e-15).log10()) as f32
}

/// Echo return loss enhancement: how much quieter `processed` is than
/// `captured` over the same span, in dB.
pub fn erle_db(captured: &[f32], processed: &[f32]) -> f32 {
    power_db(captured) - power_db(processed)
}

/// Result of [`estimate_delay`].
#[derive(Clone, Copy, Debug)]
pub struct DelayEstimate {
    /// Lag in samples at which `output` best matches `input`.
    pub lag: usize,
    /// Normalized cross-correlation at that lag, in [-1, 1].
    pub correlation: f32,
}

/// Finds the lag `d` in `0..=max_lag` maximizing the normalized correlation
/// between `output[n]` and `input[n - d]` (FFT based).
pub fn estimate_delay(input: &[f32], output: &[f32], max_lag: usize) -> DelayEstimate {
    let n = input.len().min(output.len());
    let size = (n + max_lag + 1).next_power_of_two();
    let mut planner = RealFftPlanner::<f64>::new();
    let fwd = planner.plan_fft_forward(size);
    let inv = planner.plan_fft_inverse(size);
    let mut a = vec![0.0f64; size];
    let mut b = vec![0.0f64; size];
    for i in 0..n {
        a[i] = input[i] as f64;
        b[i] = output[i] as f64;
    }
    let mut fa = fwd.make_output_vec();
    let mut fb = fwd.make_output_vec();
    fwd.process(&mut a, &mut fa).expect("fft");
    fwd.process(&mut b, &mut fb).expect("fft");
    // corr[d] = sum_n out[n] * in[n - d]  ->  IFFT(FB * conj(FA))
    let mut prod: Vec<_> = fa
        .iter()
        .zip(fb.iter())
        .map(|(x, y)| y * x.conj())
        .collect();
    let mut corr = inv.make_output_vec();
    inv.process(&mut prod, &mut corr).expect("ifft");

    let in_energy: f64 = input[..n].iter().map(|&v| (v as f64).powi(2)).sum();
    let out_energy: f64 = output[..n].iter().map(|&v| (v as f64).powi(2)).sum();
    let norm = (in_energy * out_energy).sqrt().max(1e-20) * size as f64;
    let mut best = DelayEstimate {
        lag: 0,
        correlation: f32::MIN,
    };
    for (lag, &c) in corr.iter().enumerate().take(max_lag + 1) {
        let v = (c / norm) as f32;
        if v > best.correlation {
            best = DelayEstimate {
                lag,
                correlation: v,
            };
        }
    }
    best
}

/// Result of [`estimate_group_delay`].
#[derive(Clone, Copy, Debug)]
pub struct GroupDelay {
    /// Coherence-weighted mean group delay in samples.
    pub samples: f64,
    /// Mean magnitude-squared coherence over the band (0..1).
    pub coherence: f64,
}

/// Latency from the phase slope of the input->output cross spectrum
/// (Welch, Hann, 16384-point segments, 50% overlap), weighted by coherence
/// over `[lo_hz, hi_hz]` at 48 kHz.
///
/// Unlike the cross-correlation peak, this is not biased when a processor
/// reshapes the spectrum or attenuates parts of the signal, which noise
/// suppressors do by design. Unambiguous for delays below 8192 samples.
pub fn estimate_group_delay(
    input: &[f32],
    output: &[f32],
    lo_hz: f64,
    hi_hz: f64,
) -> Option<GroupDelay> {
    const NFFT: usize = 16384;
    let n = input.len().min(output.len());
    if n < NFFT {
        return None;
    }
    let window: Vec<f64> = (0..NFFT)
        .map(|i| 0.5 - 0.5 * (2.0 * std::f64::consts::PI * i as f64 / NFFT as f64).cos())
        .collect();
    let mut planner = RealFftPlanner::<f64>::new();
    let fft = planner.plan_fft_forward(NFFT);
    let bins = NFFT / 2 + 1;
    let mut sxy = vec![realfft::num_complex::Complex64::new(0.0, 0.0); bins];
    let mut sxx = vec![0.0f64; bins];
    let mut syy = vec![0.0f64; bins];
    let (mut a, mut b) = (fft.make_input_vec(), fft.make_input_vec());
    let (mut fa, mut fb) = (fft.make_output_vec(), fft.make_output_vec());
    let mut start = 0;
    while start + NFFT <= n {
        for i in 0..NFFT {
            a[i] = input[start + i] as f64 * window[i];
            b[i] = output[start + i] as f64 * window[i];
        }
        fft.process(&mut a, &mut fa).ok()?;
        fft.process(&mut b, &mut fb).ok()?;
        for k in 0..bins {
            sxy[k] += fb[k] * fa[k].conj();
            sxx[k] += fa[k].norm_sqr();
            syy[k] += fb[k].norm_sqr();
        }
        start += NFFT / 2;
    }
    let k0 = ((lo_hz / 48_000.0) * NFFT as f64) as usize;
    let k1 = (((hi_hz / 48_000.0) * NFFT as f64) as usize).min(bins - 2);
    let coh = |k: usize| sxy[k].norm_sqr() / (sxx[k] * syy[k]).max(1e-300);
    let (mut num, mut den, mut coh_sum, mut count) = (0.0f64, 0.0f64, 0.0f64, 0.0f64);
    for k in k0.max(1)..k1 {
        let w = coh(k).min(coh(k + 1));
        let dphi = (sxy[k + 1] * sxy[k].conj()).arg();
        num += w * (-dphi * NFFT as f64 / (2.0 * std::f64::consts::PI));
        den += w;
        coh_sum += coh(k);
        count += 1.0;
    }
    (den > 0.0).then(|| GroupDelay {
        samples: num / den,
        coherence: coh_sum / count.max(1.0),
    })
}

/// Processing latency in samples: the cross-correlation peak gives a coarse
/// alignment (exact for most models, but biased when a suppressor reshapes
/// the spectrum), then the group delay of the aligned pair refines it
/// (unbiased, but only accurate for small residual delays). Returns the
/// latency and the coherence of the refinement.
pub fn estimate_latency(input: &[f32], output: &[f32], max_lag: usize) -> Option<(f64, f64)> {
    let coarse = estimate_delay(input, output, max_lag);
    let lag = coarse.lag;
    let n = input.len().min(output.len());
    if n <= lag {
        return None;
    }
    // output[n] ~ input[n - lag]: compare input[..n - lag] with output[lag..].
    let fine = estimate_group_delay(&input[..n - lag], &output[lag..n], 300.0, 6000.0)?;
    Some((lag as f64 + fine.samples, fine.coherence))
}

/// Largest absolute sample-to-sample step, a simple click detector.
pub fn max_step(x: &[f32]) -> f32 {
    x.windows(2)
        .map(|w| (w[1] - w[0]).abs())
        .fold(0.0, f32::max)
}

/// Percentile (0..=100) of a sample of timings or values.
pub fn percentile(values: &[f64], pct: f64) -> f64 {
    if values.is_empty() {
        return f64::NAN;
    }
    let mut v = values.to_vec();
    v.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let rank = (pct / 100.0 * (v.len() - 1) as f64).round() as usize;
    v[rank.min(v.len() - 1)]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_known_delay() {
        let x = crate::synth::speech_like(48_000, 3);
        let d = 1234;
        let mut y = vec![0.0f32; x.len()];
        y[d..].copy_from_slice(&x[..x.len() - d]);
        let est = estimate_delay(&x, &y, 4800);
        assert_eq!(est.lag, d);
        assert!(est.correlation > 0.95);
    }
}
