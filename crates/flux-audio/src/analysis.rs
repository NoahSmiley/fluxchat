//! Signal levels.

/// Mean power in dBFS (full-scale sine = -3 dBFS); `-inf`-safe floor of -150.
pub fn power_db(x: &[f32]) -> f32 {
    if x.is_empty() {
        return -150.0;
    }
    let p = x.iter().map(|&v| (v as f64) * (v as f64)).sum::<f64>() / x.len() as f64;
    (10.0 * p.max(1e-15).log10()) as f32
}
