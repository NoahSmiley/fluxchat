//! Runs DPDFNet-2 as tract builds it and with its native paths over every
//! clip, compares every output sample's bits, and times both per 10 ms frame.
//! Exits 1 on any difference. The weights come from `$FLUX_AUDIO_MODELS_DIR`
//! (`<dir>/dpdfnet/dpdfnet2_48khz_hr.onnx`), the clips from `$FLUX_DNS5_DIR`.

// flux-audio's own sources, as the app builds them.
#[allow(dead_code, unused_imports)]
#[path = "../../../src/frame.rs"]
mod frame;
#[allow(dead_code, unused_imports)]
#[path = "../../../src/ns/mod.rs"]
mod ns;

mod corpus;

use std::time::{Duration, Instant};

use ns::{NoiseSuppressor, NsModel, NsOptions};

fn run(
    ns: &mut dyn NoiseSuppressor,
    input: &[[f32; corpus::FRAME]],
    took: &mut Duration,
) -> Vec<f32> {
    ns.restart();
    let mut out = Vec::with_capacity(input.len() * corpus::FRAME);
    for frame in input {
        let mut f = *frame;
        let t = Instant::now();
        ns.process_frame(&mut f);
        *took += t.elapsed();
        out.extend_from_slice(&f);
    }
    out
}

fn main() {
    let opts = NsOptions::default();
    let clips = corpus::clips().unwrap_or_else(|e| {
        eprintln!("{e}");
        std::process::exit(2)
    });
    let t = Instant::now();
    let mut reference = NsModel::DpdfNet2
        .build_reference(&opts)
        .unwrap_or_else(|e| {
            eprintln!("{e} (set FLUX_AUDIO_MODELS_DIR)");
            std::process::exit(2)
        });
    let reference_ms = t.elapsed().as_secs_f64() * 1e3;
    let t = Instant::now();
    let mut native = NsModel::DpdfNet2.build(&opts).expect("the model loads");
    let native_ms = t.elapsed().as_secs_f64() * 1e3;
    println!(
        "DPDFNet-2 loaded in {reference_ms:.0} ms as tract builds it, {native_ms:.0} ms with the native paths \
         and their checks ({} {})",
        std::env::consts::OS,
        std::env::consts::ARCH
    );
    println!("{:<64} {:>9} {:>10}", "clip", "samples", "mismatches");
    let (mut samples, mut differ, mut frames) = (0usize, 0usize, 0usize);
    let (mut t_ref, mut t_native) = (Duration::ZERO, Duration::ZERO);
    for clip in &clips {
        let input = corpus::frames(&clip.samples);
        let a = run(reference.as_mut(), &input, &mut t_ref);
        let b = run(native.as_mut(), &input, &mut t_native);
        let m = corpus::mismatches(&a, &b);
        println!("{:<64} {:>9} {:>10}", clip.name, a.len(), m);
        samples += a.len();
        differ += m;
        frames += input.len();
    }
    let per = |d: Duration| d.as_secs_f64() * 1e3 / frames as f64;
    println!(
        "{} clips, {samples} samples, {differ} mismatches; per 10 ms frame: {:.3} ms as tract builds it, \
         {:.3} ms with the native paths",
        clips.len(),
        per(t_ref),
        per(t_native)
    );
    if differ > 0 {
        std::process::exit(1);
    }
}
