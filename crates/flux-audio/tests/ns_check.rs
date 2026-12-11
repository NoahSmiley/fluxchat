//! DPDFNet-2 with its native paths against DPDFNet-2 as tract builds it, over
//! the DNS5 headset clips and three synthetic ones: every output sample's
//! bits, of the model alone and of the whole capture chain (echo canceller,
//! gain control, model, limiter). Needs the weights (`$FLUX_AUDIO_MODELS_DIR`)
//! and the clips (`$FLUX_DNS5_DIR`); `scripts/ns-check.sh` runs it.

#[path = "../tools/ns-check/src/corpus.rs"]
mod corpus;

use flux_audio::ns::{NoiseSuppressor, NsModel, NsOptions};
use flux_audio::{EngineConfig, VoiceEngine};

fn model_alone(ns: &mut dyn NoiseSuppressor, input: &[[f32; corpus::FRAME]]) -> Vec<f32> {
    ns.restart();
    let mut out = Vec::with_capacity(input.len() * corpus::FRAME);
    for frame in input {
        let mut f = *frame;
        ns.process_frame(&mut f);
        out.extend_from_slice(&f);
    }
    out
}

/// The whole chain around `ns`, as a call starts it; hands `ns` back.
fn chain(
    ns: Box<dyn NoiseSuppressor>,
    input: &[[f32; corpus::FRAME]],
) -> (Vec<f32>, Box<dyn NoiseSuppressor>) {
    let mut engine = VoiceEngine::with_suppressor(EngineConfig::default(), ns);
    let mut out = Vec::with_capacity(input.len() * corpus::FRAME);
    for frame in input {
        let mut f = *frame;
        engine.process_capture(&mut f);
        out.extend_from_slice(&f);
    }
    (out, engine.into_suppressor())
}

#[test]
#[ignore = "needs the DNS5 clips and DPDFNet-2's weights: scripts/ns-check.sh"]
fn native_paths_match_tract_bit_for_bit_on_every_clip() {
    let opts = NsOptions::default();
    let clips = corpus::clips().unwrap();
    let mut reference = NsModel::DpdfNet2.build_reference(&opts).unwrap();
    let mut native = NsModel::DpdfNet2.build(&opts).unwrap();
    println!(
        "{:<64} {:>9} {:>16} {:>16}",
        "clip", "samples", "model mismatches", "chain mismatches"
    );
    let (mut samples, mut differ) = (0, 0);
    for clip in &clips {
        let input = corpus::frames(&clip.samples);
        let a = model_alone(reference.as_mut(), &input);
        let b = model_alone(native.as_mut(), &input);
        let model = corpus::mismatches(&a, &b);
        let (c, r) = chain(reference, &input);
        let (d, n) = chain(native, &input);
        (reference, native) = (r, n);
        let whole = corpus::mismatches(&c, &d);
        println!(
            "{:<64} {:>9} {:>16} {:>16}",
            clip.name,
            a.len(),
            model,
            whole
        );
        samples += a.len();
        differ += model + whole;
    }
    println!(
        "{} clips, {samples} samples each way, {differ} mismatches",
        clips.len()
    );
    assert!(clips.len() >= 41, "the 38 DNS5 clips and 3 synthetic ones");
    assert_eq!(differ, 0);
}
