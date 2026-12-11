//! The material the native paths are checked on, and the comparison: shared
//! by the ns-check tool (the model alone, on any computer) and flux-audio's
//! `ns_check` test (the model and the whole capture chain).
//!
//! The material: the 38 DNS5 headset clips (`$FLUX_DNS5_DIR`, by default
//! `~/projects/fluxchat-testdata/dns5/V5_dev_testset/Track1_Headset/noisy`),
//! then 10 s each of digital silence, a full-scale clipped tone and a
//! microphone's noise floor with nothing else.

use std::path::{Path, PathBuf};

pub const RATE: usize = 48_000;
pub const FRAME: usize = 480;

pub struct Clip {
    pub name: String,
    pub samples: Vec<f32>,
}

/// Where the DNS5 headset clips are.
pub fn dns5_dir() -> PathBuf {
    std::env::var_os("FLUX_DNS5_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            let home = std::env::var_os("HOME")
                .or_else(|| std::env::var_os("USERPROFILE"))
                .unwrap_or_default();
            Path::new(&home)
                .join("projects/fluxchat-testdata/dns5/V5_dev_testset/Track1_Headset/noisy")
        })
}

/// A 48 kHz mono WAV file, 16-bit PCM or 32-bit float.
pub fn read_wav(path: &Path) -> Result<Vec<f32>, String> {
    let bytes = std::fs::read(path).map_err(|e| format!("{}: {e}", path.display()))?;
    if bytes.len() < 12 || &bytes[..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return Err(format!("{}: not a WAV file", path.display()));
    }
    let u16_at = |i: usize| u16::from_le_bytes([bytes[i], bytes[i + 1]]);
    let u32_at =
        |i: usize| u32::from_le_bytes([bytes[i], bytes[i + 1], bytes[i + 2], bytes[i + 3]]);
    let mut format = None;
    let mut at = 12;
    while at + 8 <= bytes.len() {
        let id = &bytes[at..at + 4];
        let len = u32_at(at + 4) as usize;
        let body = at + 8;
        let end = (body + len).min(bytes.len());
        if id == b"fmt " && len >= 16 {
            // (format tag, channels, rate, bits)
            format = Some((
                u16_at(body),
                u16_at(body + 2),
                u32_at(body + 4),
                u16_at(body + 14),
            ));
        } else if id == b"data" {
            let data = &bytes[body..end];
            return match format {
                Some((1, 1, 48_000, 16)) => Ok(data
                    .chunks_exact(2)
                    .map(|b| i16::from_le_bytes([b[0], b[1]]) as f32 / 32_768.0)
                    .collect()),
                Some((3, 1, 48_000, 32)) => Ok(data
                    .chunks_exact(4)
                    .map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]]))
                    .collect()),
                other => Err(format!("{}: unsupported format {other:?}", path.display())),
            };
        }
        at = body + len + (len & 1);
    }
    Err(format!("{}: no data", path.display()))
}

/// The DNS5 clips (sorted by name) and the three synthetic ones.
pub fn clips() -> Result<Vec<Clip>, String> {
    let dir = dns5_dir();
    let mut paths: Vec<PathBuf> = std::fs::read_dir(&dir)
        .map_err(|e| format!("{}: {e} (set FLUX_DNS5_DIR)", dir.display()))?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.extension().is_some_and(|x| x.eq_ignore_ascii_case("wav")))
        .collect();
    paths.sort();
    let mut clips = Vec::new();
    for p in paths {
        clips.push(Clip {
            name: p
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned(),
            samples: read_wav(&p)?,
        });
    }
    let n = 10 * RATE;
    clips.push(Clip {
        name: "synthetic: digital silence".into(),
        samples: vec![0.0; n],
    });
    // A 997 Hz sine at twice full scale, clipped: a square-ish wave at full scale.
    clips.push(Clip {
        name: "synthetic: full-scale clipped tone".into(),
        samples: (0..n)
            .map(|i| {
                (2.0 * (std::f32::consts::TAU * 997.0 * i as f32 / RATE as f32).sin())
                    .clamp(-1.0, 1.0)
            })
            .collect(),
    });
    // A microphone's own noise floor: pink-ish noise at about -60 dBFS RMS.
    let mut seed = 0x2545_f491_4f6c_dd1du64;
    let mut lp = 0f32;
    clips.push(Clip {
        name: "synthetic: mic-level noise only".into(),
        samples: (0..n)
            .map(|_| {
                seed ^= seed << 13;
                seed ^= seed >> 7;
                seed ^= seed << 17;
                let white = (seed >> 40) as f32 / (1u64 << 24) as f32 * 2.0 - 1.0;
                lp = 0.97 * lp + 0.03 * white;
                white * 0.0012 + lp * 0.01
            })
            .collect(),
    });
    Ok(clips)
}

/// 10 ms frames of `x`, the last one padded with silence.
pub fn frames(x: &[f32]) -> Vec<[f32; FRAME]> {
    x.chunks(FRAME)
        .map(|c| {
            let mut f = [0f32; FRAME];
            f[..c.len()].copy_from_slice(c);
            f
        })
        .collect()
}

/// Samples whose bits differ.
pub fn mismatches(a: &[f32], b: &[f32]) -> usize {
    a.iter()
        .zip(b)
        .filter(|(x, y)| x.to_bits() != y.to_bits())
        .count()
        + a.len().abs_diff(b.len())
}
